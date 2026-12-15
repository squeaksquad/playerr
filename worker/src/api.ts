// Ingest/admin API. Everything here sits behind requireIngestToken.
import { Hono } from "hono";
import { cors } from "hono/cors";
import { passkeys } from "./passkeys.ts";
import { requireAdmin, type AdminVars } from "./auth.ts";
import { now, slugify, uniqueSlug, type AlbumRow, type TrackRow, type VersionRow } from "./db.ts";
import { decryptToken, encryptToken, hashPassword, newToken, sha256Hex, type ShareRow } from "./shares.ts";
import { carryForward, insertComment, listComments, setResolved, validateComment, type CommentInput } from "./comments.ts";
import { AGENT_UPLOAD_MAX_BYTES, AGENT_UPLOAD_TTL_SECONDS, dispatchJob, finalizeUpload, markJob, type JobRow } from "./ingest.ts";
import { presignUrl } from "./presign.ts";
import { approveAlbum, approveRemainingTracks, streamObject } from "./shares.ts";
import { defaultPrefs, emailReady, notifyDeliverables, sendTest, validTimezone, type NotificationPrefs } from "./notify.ts";
import { adminCollaborators, collaboratorAdmin, LABEL_MAX } from "./collaborators.ts";
import { agentsAdmin } from "./agents.ts";

export const api = new Hono<{ Bindings: Env; Variables: AdminVars }>();
// Dev only: the app runs on another localhost port. In production the app is
// same-origin and no cross-origin request ever reaches these routes.
api.use("*", cors({
  origin: (o) => (/^https?:\/\/localhost(:\d+)?$/.test(o ?? "") ? o : ""),
  allowHeaders: ["authorization", "content-type", "range"], allowMethods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  exposeHeaders: ["content-range", "content-length", "accept-ranges", "etag"],
  credentials: true, // the admin session cookie, from the dev app's port
}));
api.use("*", requireAdmin);
api.route("/passkeys", passkeys);
api.route("/", collaboratorAdmin);
api.route("/", agentsAdmin as unknown as Hono<{ Bindings: Env; Variables: AdminVars }>);

api.get("/whoami", (c) => c.json({ admin: c.get("admin"), via: c.get("via") }));

// ---- albums ---------------------------------------------------------------

api.get("/albums", async (c) => {
  // new_comments: client comments (through a share link, not carried over) since the admin last opened the album.
  // track_count / tracks_approved: for "2 of 5 approved" on an album not yet approved.
  const { results } = await c.env.DB.prepare(
    `SELECT a.*, (SELECT COUNT(*) FROM comments c JOIN versions v ON v.id = c.version_id JOIN tracks t ON t.id = v.track_id
                   WHERE t.album_id = a.id AND c.share_id IS NOT NULL AND c.carried_from IS NULL
                     AND c.created_at > COALESCE(a.comments_seen_at, '')) AS new_comments,
            (SELECT COUNT(*) FROM tracks t WHERE t.album_id = a.id) AS track_count,
            (SELECT COUNT(*) FROM tracks t WHERE t.album_id = a.id AND t.approved_at IS NOT NULL) AS tracks_approved,
            (SELECT MAX(v.created_at) FROM versions v JOIN tracks t ON t.id = v.track_id WHERE t.album_id = a.id) AS last_upload,
            (SELECT MAX(c.created_at) FROM comments c JOIN versions v ON v.id = c.version_id JOIN tracks t ON t.id = v.track_id
                   WHERE t.album_id = a.id AND c.share_id IS NOT NULL AND c.carried_from IS NULL) AS last_comment
       FROM albums a ORDER BY a.created_at DESC`,
  ).all<AlbumRow & { new_comments: number; track_count: number; tracks_approved: number; last_upload: string | null; last_comment: string | null }>();
  return c.json(results);
});

api.post("/albums", async (c) => {
  const body = await c.req.json<{ title?: string; artist?: string; slug?: string }>();
  if (!body.title?.trim()) return c.json({ error: "title is required" }, 400);
  // Re-ingesting the same album title by the same artist attaches to it.
  const existing = await c.env.DB.prepare("SELECT * FROM albums WHERE title = ? AND IFNULL(artist,'') = IFNULL(?,'')")
    .bind(body.title.trim(), body.artist?.trim() ?? null).first<AlbumRow>();
  if (existing) return c.json(existing, 200);
  const album: AlbumRow = {
    id: crypto.randomUUID(), slug: await uniqueSlug(c.env.DB, slugify(body.slug ?? body.title)),
    title: body.title.trim(), artist: body.artist?.trim() ?? null, artwork_key: null, deliverables_url: null, approved_at: null, approved_by: null, approved_share_id: null, comments_seen_at: null, created_at: now(), updated_at: now(),
  };
  await c.env.DB.prepare("INSERT INTO albums (id, slug, title, artist, artwork_key, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .bind(album.id, album.slug, album.title, album.artist, album.artwork_key, album.created_at, album.updated_at).run();
  return c.json(album, 201);
});

api.get("/albums/:id", async (c) => {
  const id = c.req.param("id");
  const album = await c.env.DB.prepare("SELECT * FROM albums WHERE id = ? OR slug = ?").bind(id, id).first<AlbumRow>();
  if (!album) return c.json({ error: "not found" }, 404);
  // Opening the album marks its comments seen; ?seen=0 (an agent reading it through MCP) leaves them new.
  if (c.req.query("seen") !== "0") c.executionCtx.waitUntil(c.env.DB.prepare("UPDATE albums SET comments_seen_at = ? WHERE id = ?").bind(now(), album.id).run());
  const tracks = (await c.env.DB.prepare("SELECT * FROM tracks WHERE album_id = ? ORDER BY position").bind(album.id).all<TrackRow>()).results;
  const versions = (await c.env.DB.prepare(
    "SELECT v.* FROM versions v JOIN tracks t ON t.id = v.track_id WHERE t.album_id = ? ORDER BY t.position, v.version_number",
  ).bind(album.id).all<VersionRow>()).results;
  const requests = (await c.env.DB.prepare(
    "SELECT r.email, r.created_at, r.notified_at, r.track_id, t.title AS track_title FROM deliverables_requests r LEFT JOIN tracks t ON t.id = r.track_id WHERE r.album_id = ? ORDER BY r.created_at",
  ).bind(album.id).all<{ email: string; created_at: string; notified_at: string | null; track_id: string | null; track_title: string | null }>()).results;
  return c.json({
    ...album,
    deliverables_requests: requests,
    ...(await adminCollaborators(c.env, album.id)),
    tracks: tracks.map((t) => ({ ...t, versions: versions.filter((v) => v.track_id === t.id) })),
  });
});

// ---- tracks ---------------------------------------------------------------

/** An album left on automatic is a single exactly when it has one track. Run after tracks are added or removed. */
const SYNC_SINGLE = "UPDATE albums SET single = ((SELECT COUNT(*) FROM tracks WHERE album_id = ?) = 1) WHERE id = ? AND single_auto = 1";

/** Statements that give tracks positions 1..n in this order. Two passes, so UNIQUE(album_id, position) never trips mid-update. */
function positionTracks(db: D1Database, ids: string[]): D1PreparedStatement[] {
  return [
    ...ids.map((id, i) => db.prepare("UPDATE tracks SET position = ? WHERE id = ?").bind(-(i + 1), id)),
    ...ids.map((id, i) => db.prepare("UPDATE tracks SET position = ? WHERE id = ?").bind(i + 1, id)),
  ];
}

async function albumTrackIds(db: D1Database, albumId: string): Promise<string[]> {
  return (await db.prepare("SELECT id FROM tracks WHERE album_id = ? ORDER BY position").bind(albumId).all<{ id: string }>()).results.map((t) => t.id);
}

async function getTrack(db: D1Database, id: string) {
  return db.prepare("SELECT * FROM tracks WHERE id = ?").bind(id).first<TrackRow>();
}

api.post("/albums/:id/tracks", async (c) => {
  const albumId = c.req.param("id");
  const body = await c.req.json<{ title?: string; position?: number }>();
  if (!body.title?.trim()) return c.json({ error: "title is required" }, 400);
  const album = await c.env.DB.prepare("SELECT id FROM albums WHERE id = ?").bind(albumId).first<{ id: string }>();
  if (!album) return c.json({ error: "album not found" }, 404);
  // Same title in the same album = same track; a new file becomes a new version. Underscores and
  // spaces, and case, count as the same, so "Song BDMaster" from a new bounce finds "Song_BDMaster".
  const existing = await c.env.DB.prepare("SELECT * FROM tracks WHERE album_id = ? AND lower(replace(title, '_', ' ')) = lower(replace(?, '_', ' ')) ORDER BY title = ? DESC, position LIMIT 1")
    .bind(albumId, body.title.trim(), body.title.trim()).first<TrackRow>();
  if (existing) return c.json(existing, 200);
  let position = body.position;
  if (position === undefined) {
    const max = await c.env.DB.prepare("SELECT MAX(position) AS m FROM tracks WHERE album_id = ?").bind(albumId).first<{ m: number | null }>();
    position = (max?.m ?? 0) + 1;
  }
  const track: TrackRow = { id: crypto.randomUUID(), album_id: albumId, position, title: body.title.trim(), created_at: now() };
  // A numbered file can ask for a position that's taken ("01_Song_Master2.wav" next to Master1):
  // it goes in there and the tracks from that position down move one place.
  const taken = await c.env.DB.prepare("SELECT 1 FROM tracks WHERE album_id = ? AND position = ?").bind(albumId, position).first();
  await c.env.DB.batch([
    ...(taken ? [
      c.env.DB.prepare("UPDATE tracks SET position = -(position + 1) WHERE album_id = ? AND position >= ?").bind(albumId, position),
      c.env.DB.prepare("UPDATE tracks SET position = -position WHERE album_id = ? AND position < 0").bind(albumId),
    ] : []),
    c.env.DB.prepare("INSERT INTO tracks (id, album_id, position, title, created_at) VALUES (?,?,?,?,?)")
      .bind(track.id, track.album_id, track.position, track.title, track.created_at),
    c.env.DB.prepare("UPDATE albums SET updated_at = ? WHERE id = ?").bind(now(), albumId),
    c.env.DB.prepare(SYNC_SINGLE).bind(albumId, albumId),
  ]);
  return c.json(track, 201);
});

/** An https link (Dropbox folder etc.) the share page opens in a new tab. Nothing else is accepted, so it can't become a javascript: link. */
function validDeliverablesUrl(s: string): boolean {
  if (s.length > 2048) return false;
  try { return new URL(s).protocol === "https:"; } catch { return false; }
}

api.patch("/albums/:id", async (c) => {
  const body = await c.req.json<{ title?: string; artist?: string | null; deliverables_url?: string | null; deliverables_label?: string | null; approved?: boolean; single?: boolean | null }>();
  const sets: string[] = [], vals: unknown[] = [];
  if (body.title !== undefined) { if (!body.title.trim()) return c.json({ error: "title cannot be empty" }, 400); sets.push("title = ?"); vals.push(body.title.trim()); }
  if (body.artist !== undefined) { sets.push("artist = ?"); vals.push(body.artist?.trim() || null); }
  if (body.deliverables_url !== undefined) {
    const url = body.deliverables_url?.trim() || null;
    if (url !== null && !validDeliverablesUrl(url)) return c.json({ error: "deliverables link must be an https:// URL" }, 400);
    sets.push("deliverables_url = ?"); vals.push(url);
  }
  if (body.deliverables_label !== undefined) {
    const label = body.deliverables_label?.trim() || null;
    if (label && label.length > LABEL_MAX) return c.json({ error: `the name is at most ${LABEL_MAX} characters` }, 400);
    sets.push("deliverables_label = ?"); vals.push(label);
  }
  // Admin override: mark approved (no link) or reset so the client approves again.
  if (body.approved === true) { sets.push("approved_at = COALESCE(approved_at, ?)", "approved_by = COALESCE(approved_by, 'you')"); vals.push(now()); }
  else if (body.approved === false) { sets.push("approved_at = NULL", "approved_by = NULL", "approved_share_id = NULL"); }
  // true/false: the admin's choice; null: back to automatic (a single when it has one track).
  if (body.single === null) { sets.push("single_auto = 1", "single = ((SELECT COUNT(*) FROM tracks t WHERE t.album_id = albums.id) = 1)"); }
  else if (body.single !== undefined) { sets.push("single = ?", "single_auto = 0"); vals.push(body.single ? 1 : 0); }
  if (!sets.length) return c.json({ error: "nothing to update" }, 400);
  sets.push("updated_at = ?"); vals.push(now());
  const r = await c.env.DB.prepare(`UPDATE albums SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, c.req.param("id")).run();
  if (!r.meta.changes) return c.json({ error: "not found" }, 404);
  // Marking the album approved also approves its tracks that aren't yet (newest version), as the client's approval does.
  if (body.approved === true) await approveRemainingTracks(c.env, c.req.param("id"), now(), "you", null);
  const albumNow = (await c.env.DB.prepare("SELECT * FROM albums WHERE id = ?").bind(c.req.param("id")).first<AlbumRow>())!;
  if (albumNow.single) {
    // A single's track and album approval are one thing: resetting one resets the other,
    // and a track already approved when it becomes a single approves the album.
    if (body.approved === false) await c.env.DB.prepare("UPDATE tracks SET approved_at = NULL, approved_by = NULL, approved_version_id = NULL, approved_share_id = NULL WHERE album_id = ?").bind(albumNow.id).run();
    else if (body.single !== undefined && !albumNow.approved_at) {
      const t = await c.env.DB.prepare("SELECT * FROM tracks WHERE album_id = ? AND approved_at IS NOT NULL ORDER BY approved_at DESC LIMIT 1").bind(albumNow.id).first<TrackRow>();
      if (t && await approveAlbum(c.env, albumNow.id, t.approved_at!, t.approved_by ?? "you", t.approved_share_id ?? null)) body.approved = true;
    }
  }
  // A deliverables link set on an approved album (or approval with one set) emails the clients who asked.
  if (body.approved === true || body.deliverables_url) c.executionCtx.waitUntil(notifyDeliverables(c.env, c.req.param("id")));
  return c.json(await c.env.DB.prepare("SELECT * FROM albums WHERE id = ?").bind(c.req.param("id")).first<AlbumRow>());
});

// ---- album artwork (content-addressed in R2; served through share links and the admin API) ----

const ARTWORK_TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const ARTWORK_MAX = 10 * 1024 * 1024;

/** Delete an artwork object unless another album still uses it. */
async function dropArtwork(env: Env, key: string | null) {
  if (!key) return;
  const used = await env.DB.prepare("SELECT 1 FROM albums WHERE artwork_key = ? LIMIT 1").bind(key).first();
  if (!used) await env.AUDIO.delete(key).catch((err: Error) => console.error(JSON.stringify({ level: "error", message: "artwork delete failed", key, error: err.message })));
}

/** Set the album's artwork: the request body is the image (JPEG, PNG or WebP). */
api.put("/albums/:id/artwork", async (c) => {
  const album = await c.env.DB.prepare("SELECT * FROM albums WHERE id = ?").bind(c.req.param("id")).first<AlbumRow>();
  if (!album) return c.json({ error: "not found" }, 404);
  const type = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const ext = ARTWORK_TYPES[type];
  if (!ext) return c.json({ error: "artwork must be a JPEG, PNG or WebP image" }, 415);
  const bytes = await c.req.arrayBuffer();
  if (!bytes.byteLength) return c.json({ error: "empty image" }, 400);
  if (bytes.byteLength > ARTWORK_MAX) return c.json({ error: "artwork is limited to 10 MB" }, 413);
  const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const key = `artwork/${sha}.${ext}`;
  if (!(await c.env.AUDIO.head(key))) await c.env.AUDIO.put(key, bytes, { httpMetadata: { contentType: type } });
  await c.env.DB.prepare("UPDATE albums SET artwork_key = ?, updated_at = ? WHERE id = ?").bind(key, now(), album.id).run();
  if (album.artwork_key !== key) await dropArtwork(c.env, album.artwork_key);
  return c.json(await c.env.DB.prepare("SELECT * FROM albums WHERE id = ?").bind(album.id).first<AlbumRow>());
});

api.delete("/albums/:id/artwork", async (c) => {
  const album = await c.env.DB.prepare("SELECT * FROM albums WHERE id = ?").bind(c.req.param("id")).first<AlbumRow>();
  if (!album) return c.json({ error: "not found" }, 404);
  await c.env.DB.prepare("UPDATE albums SET artwork_key = NULL, updated_at = ? WHERE id = ?").bind(now(), album.id).run();
  await dropArtwork(c.env, album.artwork_key);
  return c.json(await c.env.DB.prepare("SELECT * FROM albums WHERE id = ?").bind(album.id).first<AlbumRow>());
});

/** The artwork for the admin pages. The URL carries the key's hash (?v=) only to bust caches; the key isn't exposed. */
api.get("/albums/:id/artwork", async (c) => {
  const album = await c.env.DB.prepare("SELECT artwork_key FROM albums WHERE id = ?").bind(c.req.param("id")).first<{ artwork_key: string | null }>();
  if (!album?.artwork_key) return c.json({ error: "no artwork" }, 404);
  const obj = await c.env.AUDIO.get(album.artwork_key);
  if (!obj) return c.json({ error: "no artwork" }, 404);
  return new Response(obj.body, { headers: { "content-type": obj.httpMetadata?.contentType ?? "image/jpeg", "cache-control": "private, max-age=86400" } });
});

// ---- notifications (per admin email) ----

/** The signed-in admin's email, or null for the ingest-token sign-in (no address to send to). */
const adminEmail = (a: string) => (a.includes("@") ? a.toLowerCase() : null);

api.get("/notifications", async (c) => {
  const email = adminEmail(c.get("admin"));
  if (!email) return c.json({ email: null, prefs: null, configured: false, email_ready: emailReady(c.env) });
  const row = await c.env.DB.prepare("SELECT * FROM notification_prefs WHERE email = ?").bind(email).first<NotificationPrefs>();
  return c.json({ email, prefs: row ?? defaultPrefs(email), configured: !!row, email_ready: emailReady(c.env) });
});

api.put("/notifications", async (c) => {
  const email = adminEmail(c.get("admin"));
  if (!email) return c.json({ error: "sign in with a passkey or an email code to get notifications" }, 400);
  const b = await c.req.json<Partial<NotificationPrefs> & { approvals?: number | boolean }>().catch(() => ({} as Partial<NotificationPrefs>));
  const comments = b.comments ?? "daily", downloads = b.downloads ?? "instant";
  if (!["off", "hourly", "daily"].includes(comments)) return c.json({ error: "comments must be off, hourly or daily" }, 400);
  if (!["off", "instant", "daily"].includes(downloads)) return c.json({ error: "downloads must be off, instant or daily" }, 400);
  const hour = b.digest_hour ?? 9;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return c.json({ error: "digest hour must be 0 to 23" }, 400);
  const tz = b.timezone ?? "UTC";
  if (typeof tz !== "string" || tz.length > 64 || !validTimezone(tz)) return c.json({ error: "unknown time zone" }, 400);
  const approvals = b.approvals === undefined ? 1 : b.approvals ? 1 : 0;
  const t = now();
  // Access sign-ins may not have an admin_users row yet.
  await c.env.DB.prepare("INSERT OR IGNORE INTO admin_users (email, created_at) VALUES (?, ?)").bind(email, t).run();
  // New rows start their cursors now, so turning notifications on doesn't send a backlog.
  await c.env.DB.prepare(
    `INSERT INTO notification_prefs (email, comments, downloads, approvals, digest_hour, timezone, comments_checked_at, downloads_checked_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET comments = excluded.comments, downloads = excluded.downloads, approvals = excluded.approvals,
       digest_hour = excluded.digest_hour, timezone = excluded.timezone, updated_at = excluded.updated_at`,
  ).bind(email, comments, downloads, approvals, hour, tz, t, t, t).run();
  const row = await c.env.DB.prepare("SELECT * FROM notification_prefs WHERE email = ?").bind(email).first<NotificationPrefs>();
  return c.json({ email, prefs: row, configured: true, email_ready: emailReady(c.env) });
});

api.post("/notifications/test", async (c) => {
  const email = adminEmail(c.get("admin"));
  if (!email) return c.json({ error: "sign in with a passkey or an email code to get notifications" }, 400);
  if (!emailReady(c.env)) return c.json({ error: "email sending isn't set up on this server" }, 503);
  if (!(await sendTest(c.env, email))) return c.json({ error: "couldn't send; check Email Sending is set up for the sender's domain" }, 502);
  return c.json({ ok: true });
});

/** Rename a track. Versions, comments and shares follow the id, so nothing else moves. */
api.patch("/tracks/:id", async (c) => {
  const body = await c.req.json<{ title?: string; approved?: boolean; version_id?: string; deliverables_url?: string | null; deliverables_label?: string | null }>();
  const track = await c.env.DB.prepare("SELECT * FROM tracks WHERE id = ?").bind(c.req.param("id")).first<TrackRow>();
  if (!track) return c.json({ error: "not found" }, 404);
  // The track's own deliverables link (shown on its card once the track is approved), and its button's name.
  if (body.deliverables_url !== undefined || body.deliverables_label !== undefined) {
    const label = body.deliverables_label === undefined ? track.deliverables_label ?? null : body.deliverables_label?.trim() || null;
    if (label && label.length > LABEL_MAX) return c.json({ error: `the name is at most ${LABEL_MAX} characters` }, 400);
    const url = body.deliverables_url === undefined ? track.deliverables_url ?? null : body.deliverables_url?.trim() || null;
    if (url !== null && !validDeliverablesUrl(url)) return c.json({ error: "deliverables link must be an https:// URL" }, 400);
    await c.env.DB.prepare("UPDATE tracks SET deliverables_url = ?, deliverables_label = ? WHERE id = ?").bind(url, label, track.id).run();
    if (url && !track.deliverables_url && track.approved_at) c.executionCtx.waitUntil(notifyDeliverables(c.env, track.album_id));
    return c.json(await c.env.DB.prepare("SELECT * FROM tracks WHERE id = ?").bind(track.id).first<TrackRow>());
  }
  // Admin override of a track's approval: mark (newest version, by "you") or clear.
  if (body.approved !== undefined && body.title === undefined) {
    if (body.approved) {
      // A given version_id must belong to the track; without one, the newest version.
      if (body.version_id && !(await c.env.DB.prepare("SELECT 1 FROM versions WHERE id = ? AND track_id = ?").bind(body.version_id, track.id).first()))
        return c.json({ error: "version_id must be a version of this track" }, 400);
      const at = now();
      await c.env.DB.prepare(`UPDATE tracks SET approved_at = ?, approved_by = 'you', approved_share_id = NULL,
        approved_version_id = COALESCE(?, (SELECT v.id FROM versions v WHERE v.track_id = tracks.id ORDER BY v.version_number DESC LIMIT 1)) WHERE id = ?`).bind(at, body.version_id ?? null, track.id).run();
      // A single: the track's approval is the album's (and unlocks the deliverables).
      const album = await c.env.DB.prepare("SELECT single FROM albums WHERE id = ?").bind(track.album_id).first<{ single: number }>();
      if (album?.single && await approveAlbum(c.env, track.album_id, at, "you", null)) c.executionCtx.waitUntil(notifyDeliverables(c.env, track.album_id));
      else if (track.deliverables_url) c.executionCtx.waitUntil(notifyDeliverables(c.env, track.album_id));
    } else {
      await c.env.DB.prepare("UPDATE tracks SET approved_at = NULL, approved_by = NULL, approved_version_id = NULL, approved_share_id = NULL WHERE id = ?").bind(track.id).run();
      await c.env.DB.prepare("UPDATE albums SET approved_at = NULL, approved_by = NULL, approved_share_id = NULL WHERE id = ? AND single = 1").bind(track.album_id).run();
    }
    return c.json(await c.env.DB.prepare("SELECT * FROM tracks WHERE id = ?").bind(track.id).first<TrackRow>());
  }
  if (!body.title?.trim()) return c.json({ error: "title is required" }, 400);
  const clash = await c.env.DB.prepare("SELECT id FROM tracks WHERE album_id = ? AND title = ? AND id != ?").bind(track.album_id, body.title.trim(), track.id).first();
  if (clash) return c.json({ error: "another track in this album already has that title" }, 409);
  await c.env.DB.prepare("UPDATE tracks SET title = ? WHERE id = ?").bind(body.title.trim(), track.id).run();
  await c.env.DB.prepare("UPDATE albums SET updated_at = ? WHERE id = ?").bind(now(), track.album_id).run();
  return c.json({ ...track, title: body.title.trim() });
});

/** Reorder an album: the full list of its track ids in the new order. */
api.put("/albums/:id/order", async (c) => {
  const albumId = c.req.param("id");
  const body = await c.req.json<{ track_ids?: string[] }>();
  const ids = body.track_ids ?? [];
  const tracks = (await c.env.DB.prepare("SELECT id FROM tracks WHERE album_id = ?").bind(albumId).all<{ id: string }>()).results.map((t) => t.id);
  if (!tracks.length) return c.json({ error: "album not found or empty" }, 404);
  const same = ids.length === tracks.length && new Set(ids).size === ids.length && ids.every((id) => tracks.includes(id));
  if (!same) return c.json({ error: "track_ids must contain every track of the album exactly once" }, 400);
  await c.env.DB.batch([...positionTracks(c.env.DB, ids), c.env.DB.prepare("UPDATE albums SET updated_at = ? WHERE id = ?").bind(now(), albumId)]);
  const out = (await c.env.DB.prepare("SELECT * FROM tracks WHERE album_id = ? ORDER BY position").bind(albumId).all<TrackRow>()).results;
  return c.json(out);
});

/** Admin preview: stream a version's FLAC with Range support (same engine path as a share). */
api.get("/audio/:versionId", async (c) => {
  const v = await c.env.DB.prepare("SELECT flac_key FROM versions WHERE id = ?").bind(c.req.param("versionId")).first<{ flac_key: string }>();
  if (!v) return c.json({ error: "not found" }, 404);
  return streamObject(c.env, v.flac_key, c.req.header("range"), "audio/flac", {}, c.req.method === "HEAD");
});

// ---- versions -------------------------------------------------------------

interface VersionInput {
  label?: string; notes?: string;
  flac_key: string; flac_bytes: number; original_key: string; original_filename: string; original_bytes: number; original_sha256: string;
  sample_rate: number; bit_depth: number; channels: number; duration_samples: number;
  integrated_lufs?: number | null; loudness_range?: number | null; true_peak_dbtp?: number | null; sample_peak_dbfs?: number | null;
  pcm_md5: string;
  peaks?: string | null;
}

/** Peaks are base64 of exactly PEAK_COUNT bytes; anything else is dropped rather than stored. */
const PEAK_COUNT = 1024;
function validPeaks(p: unknown): string | null {
  if (typeof p !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(p)) return null;
  try { return atob(p).length === PEAK_COUNT ? p : null; } catch { return null; }
}

const REQUIRED: (keyof VersionInput)[] = [
  "flac_key", "flac_bytes", "original_key", "original_filename", "original_bytes", "original_sha256",
  "sample_rate", "bit_depth", "channels", "duration_samples", "pcm_md5",
];

api.post("/tracks/:id/versions", async (c) => {
  const trackId = c.req.param("id");
  const body = await c.req.json<Partial<VersionInput>>();
  const missing = REQUIRED.filter((k) => body[k] === undefined || body[k] === null || body[k] === "");
  if (missing.length) return c.json({ error: `missing fields: ${missing.join(", ")}` }, 400);
  const input = body as VersionInput;
  const track = await c.env.DB.prepare("SELECT id FROM tracks WHERE id = ?").bind(trackId).first<{ id: string }>();
  if (!track) return c.json({ error: "track not found" }, 404);
  // Both objects must already be in the bucket.
  const [flac, orig] = await Promise.all([c.env.AUDIO.head(input.flac_key), c.env.AUDIO.head(input.original_key)]);
  if (!flac) return c.json({ error: `flac object not in bucket: ${input.flac_key}` }, 409);
  if (!orig) return c.json({ error: `original object not in bucket: ${input.original_key}` }, 409);
  // The same original re-ingested is the same version.
  const dup = await c.env.DB.prepare("SELECT * FROM versions WHERE track_id = ? AND original_sha256 = ?").bind(trackId, input.original_sha256).first<VersionRow>();
  if (dup) {
    // A re-ingest of a version from before peaks existed fills them in.
    const peaks = validPeaks(input.peaks);
    if (!dup.peaks && peaks) { await c.env.DB.prepare("UPDATE versions SET peaks = ? WHERE id = ?").bind(peaks, dup.id).run(); dup.peaks = peaks; }
    return c.json(dup, 200);
  }
  // Versions of a track are aligned by sample index, so they share a sample rate.
  const other = await c.env.DB.prepare("SELECT sample_rate FROM versions WHERE track_id = ? AND sample_rate != ? LIMIT 1").bind(trackId, input.sample_rate).first<{ sample_rate: number }>();
  if (other) return c.json({ error: `this track's versions are ${other.sample_rate} Hz and this file is ${input.sample_rate} Hz; versions of a track need the same sample rate` }, 409);
  const max = await c.env.DB.prepare("SELECT MAX(version_number) AS m FROM versions WHERE track_id = ?").bind(trackId).first<{ m: number | null }>();
  const v: VersionRow = {
    id: crypto.randomUUID(), track_id: trackId, version_number: (max?.m ?? 0) + 1,
    label: input.label ?? null, notes: input.notes ?? null,
    flac_key: input.flac_key, flac_bytes: input.flac_bytes, original_key: input.original_key, original_filename: input.original_filename,
    original_bytes: input.original_bytes, original_sha256: input.original_sha256,
    sample_rate: input.sample_rate, bit_depth: input.bit_depth, channels: input.channels, duration_samples: input.duration_samples,
    integrated_lufs: input.integrated_lufs ?? null, loudness_range: input.loudness_range ?? null,
    true_peak_dbtp: input.true_peak_dbtp ?? null, sample_peak_dbfs: input.sample_peak_dbfs ?? null,
    pcm_md5: input.pcm_md5, created_at: now(), peaks: validPeaks(input.peaks),
  };
  await c.env.DB.prepare(
    `INSERT INTO versions (id, track_id, version_number, label, notes, flac_key, flac_bytes, original_key, original_filename, original_bytes, original_sha256,
       sample_rate, bit_depth, channels, duration_samples, integrated_lufs, loudness_range, true_peak_dbtp, sample_peak_dbfs, pcm_md5, created_at, peaks)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(
    v.id, v.track_id, v.version_number, v.label, v.notes, v.flac_key, v.flac_bytes, v.original_key, v.original_filename, v.original_bytes, v.original_sha256,
    v.sample_rate, v.bit_depth, v.channels, v.duration_samples, v.integrated_lufs, v.loudness_range, v.true_peak_dbtp, v.sample_peak_dbfs, v.pcm_md5, v.created_at, v.peaks,
  ).run();
  return c.json(v, 201);
});

/** Set a version's waveform peaks (the CLI's --backfill-peaks, for versions ingested before peaks existed). */
api.put("/versions/:id/peaks", async (c) => {
  const body = await c.req.json<{ peaks?: unknown }>().catch(() => ({} as { peaks?: unknown }));
  const peaks = validPeaks(body.peaks);
  if (!peaks) return c.json({ error: `peaks must be base64 of ${PEAK_COUNT} bytes` }, 400);
  const r = await c.env.DB.prepare("UPDATE versions SET peaks = ? WHERE id = ?").bind(peaks, c.req.param("id")).run();
  if (!r.meta.changes) return c.json({ error: "version not found" }, 404);
  return c.json({ ok: true });
});

// ---- stacks: moving versions between tracks, deleting versions, tracks and albums ----

/** Statements that put these versions on `trackId`, numbered 1..n (oldest first) in this order. Two passes, like positionTracks. */
function numberVersions(db: D1Database, trackId: string, ids: string[]): D1PreparedStatement[] {
  return [
    ...ids.map((id, i) => db.prepare("UPDATE versions SET track_id = ?, version_number = ? WHERE id = ?").bind(trackId, -(i + 1), id)),
    ...ids.map((id, i) => db.prepare("UPDATE versions SET version_number = ? WHERE id = ?").bind(i + 1, id)),
  ];
}

async function trackVersions(db: D1Database, trackId: string): Promise<VersionRow[]> {
  return (await db.prepare("SELECT * FROM versions WHERE track_id = ? ORDER BY version_number").bind(trackId).all<VersionRow>()).results;
}

/**
 * A last word like "BDMaster2", "Mix3" or "JDMix12" numbers the bounce; the player numbers versions
 * itself, so titles drop it: "Typical JDMix5 BDMaster1" → "Typical JDMix5 BDMaster". Same rule as
 * strip_bounce_number in ingest/playerr_ingest.py.
 */
export function stripBounceNumber(title: string): string {
  return title.trim().replace(/((?<![a-z0-9])[a-z]*(?:mix|master|mstr))\d+\s*$/i, "$1");
}

/** A track title from a bounce's filename, the way ingest makes one: "03 - Song_Name_Master2.wav" → "Song Name Master". */
function titleFromFilename(name: string): string {
  const stem = name.replace(/\.[^.]*$/, "").replace(/_/g, " ");
  return stripBounceNumber(/^\s*\d{1,3}\s*[-. ]+\s*(.+)$/.exec(stem)?.[1] ?? stem);
}

const kHz = (rate: number) => `${rate / 1000} kHz`;

/**
 * Delete the audio of versions that are gone, unless another version still
 * uses it: keys are content-addressed, so one file can back versions on other
 * tracks or albums. Returns how many objects were deleted.
 */
async function deleteUnusedObjects(env: Env, gone: VersionRow[]): Promise<number> {
  const keys = [...new Set(gone.flatMap((v) => [v.flac_key, v.original_key]))];
  if (!keys.length) return 0;
  const refs = await env.DB.batch(keys.map((k) => env.DB.prepare("SELECT 1 FROM versions WHERE flac_key = ?1 OR original_key = ?1 LIMIT 1").bind(k)));
  const unused = keys.filter((_, i) => !refs[i]!.results.length);
  if (!unused.length) return 0;
  try {
    await env.AUDIO.delete(unused);
  } catch (err) { // the rows are already gone; the objects are orphans, not a failure of the delete
    console.error(JSON.stringify({ level: "error", message: "audio delete failed", keys: unused, error: (err as Error).message }));
    return 0;
  }
  return unused.length;
}

/**
 * Stack a track onto another: its versions become the other track's newest
 * versions, in their order, and its own row goes. The target keeps its title,
 * position and links; links to the stacked track now open the target.
 */
api.post("/tracks/:id/stack", async (c) => {
  const db = c.env.DB;
  const body = await c.req.json<{ onto?: string }>().catch(() => ({} as { onto?: string }));
  if (!body.onto) return c.json({ error: "onto is required" }, 400);
  const [from, onto] = await Promise.all([getTrack(db, c.req.param("id")), getTrack(db, body.onto)]);
  if (!from || !onto) return c.json({ error: "track not found" }, 404);
  if (from.id === onto.id) return c.json({ error: "a track can't be stacked onto itself" }, 400);
  if (from.album_id !== onto.album_id) return c.json({ error: "the tracks are in different albums" }, 400);
  const [moving, staying] = await Promise.all([trackVersions(db, from.id), trackVersions(db, onto.id)]);
  // The player switches versions sample for sample, which needs one rate per track.
  const [a, b] = [moving[0]?.sample_rate, staying[0]?.sample_rate];
  if (a !== undefined && b !== undefined && a !== b) return c.json({ error: `“${from.title}” is ${kHz(a)} and “${onto.title}” is ${kHz(b)}; versions of a track need the same sample rate` }, 409);
  const order = (await albumTrackIds(db, from.album_id)).filter((id) => id !== from.id);
  await db.batch([
    ...numberVersions(db, onto.id, [...staying, ...moving].map((v) => v.id)),
    db.prepare("UPDATE shares SET scope_id = ? WHERE scope = 'track' AND scope_id = ?").bind(onto.id, from.id),
    db.prepare("DELETE FROM tracks WHERE id = ?").bind(from.id), // no versions left to cascade to
    ...positionTracks(db, order),
    db.prepare("UPDATE albums SET updated_at = ? WHERE id = ?").bind(now(), from.album_id),
    db.prepare(SYNC_SINGLE).bind(from.album_id, from.album_id),
  ]);
  return c.json({ track_id: onto.id, versions: staying.length + moving.length });
});

/** Take a version out of its stack: it becomes a track of its own, just below the one it leaves. */
api.post("/versions/:id/unstack", async (c) => {
  const db = c.env.DB;
  const v = await getVersion(db, c.req.param("id"));
  if (!v) return c.json({ error: "version not found" }, 404);
  const track = (await getTrack(db, v.track_id))!;
  const rest = (await trackVersions(db, track.id)).filter((x) => x.id !== v.id);
  if (!rest.length) return c.json({ error: "this is the track's only version" }, 400);
  // Named from its file, as ingest would have named it; when that's taken (ingest stacked it
  // because the names matched), after the track and the version instead.
  const titles = new Set((await db.prepare("SELECT title FROM tracks WHERE album_id = ?").bind(track.album_id).all<{ title: string }>()).results.map((t) => t.title));
  let title = titleFromFilename(v.original_filename);
  if (!title || titles.has(title)) title = `${track.title} (${v.label?.trim() || `v${v.version_number}`})`;
  for (let n = 2, base = title; titles.has(title); n++) title = `${base} ${n}`;
  const order = await albumTrackIds(db, track.album_id);
  const created: TrackRow = { id: crypto.randomUUID(), album_id: track.album_id, position: order.indexOf(track.id) + 2, title, created_at: now() };
  order.splice(created.position - 1, 0, created.id);
  await db.batch([
    // Position 0 is never used, so the row can go in before everything is renumbered.
    db.prepare("INSERT INTO tracks (id, album_id, position, title, created_at) VALUES (?,?,0,?,?)").bind(created.id, created.album_id, created.title, created.created_at),
    ...positionTracks(db, order),
    ...numberVersions(db, created.id, [v.id]),
    ...numberVersions(db, track.id, rest.map((x) => x.id)),
    db.prepare("UPDATE albums SET updated_at = ? WHERE id = ?").bind(now(), track.album_id),
    db.prepare(SYNC_SINGLE).bind(track.album_id, track.album_id),
  ]);
  return c.json(created, 201);
});

/** Label a version ("vocal up", "Prod"; null or empty clears it), or mark it a rough
 *  (named "Rough", and the numbered versions count from v1 without it). */
api.patch("/versions/:id", async (c) => {
  const body = await c.req.json<{ label?: string | null; rough?: boolean }>().catch(() => ({} as { label?: string | null; rough?: boolean }));
  const sets: string[] = [], vals: unknown[] = [];
  if ("label" in body) {
    const label = body.label?.trim() || null;
    if (label && label.length > 60) return c.json({ error: "labels are limited to 60 characters" }, 400);
    sets.push("label = ?"); vals.push(label);
  }
  if (body.rough !== undefined) { sets.push("rough = ?"); vals.push(body.rough ? 1 : 0); }
  if (!sets.length) return c.json({ error: "nothing to update" }, 400);
  const r = await c.env.DB.prepare(`UPDATE versions SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, c.req.param("id")).run();
  if (!r.meta.changes) return c.json({ error: "version not found" }, 404);
  await c.env.DB.prepare("UPDATE albums SET updated_at = ? WHERE id = (SELECT t.album_id FROM tracks t JOIN versions v ON v.track_id = t.id WHERE v.id = ?)").bind(now(), c.req.param("id")).run();
  const v = await c.env.DB.prepare("SELECT id, label, rough FROM versions WHERE id = ?").bind(c.req.param("id")).first<{ id: string; label: string | null; rough: number }>();
  return c.json(v);
});

/** Delete one version with its comments. Its files leave the bucket unless another version uses them. */
api.delete("/versions/:id", async (c) => {
  const db = c.env.DB;
  const v = await getVersion(db, c.req.param("id"));
  if (!v) return c.json({ error: "version not found" }, 404);
  const rest = (await trackVersions(db, v.track_id)).filter((x) => x.id !== v.id);
  if (!rest.length) return c.json({ error: "this is the track's only version; delete the track instead" }, 409);
  await db.batch([
    db.prepare("DELETE FROM versions WHERE id = ?").bind(v.id), // comments cascade; play events keep their row without it
    ...numberVersions(db, v.track_id, rest.map((x) => x.id)),
    db.prepare("UPDATE albums SET updated_at = ? WHERE id = (SELECT album_id FROM tracks WHERE id = ?)").bind(now(), v.track_id),
  ]);
  return c.json({ files_deleted: await deleteUnusedObjects(c.env, [v]) });
});

/** Delete a track with every version and comment on it. Links to just this track are revoked; album links carry on without it. */
api.delete("/tracks/:id", async (c) => {
  const db = c.env.DB;
  const track = await getTrack(db, c.req.param("id"));
  if (!track) return c.json({ error: "not found" }, 404);
  const versions = await trackVersions(db, track.id);
  const order = (await albumTrackIds(db, track.album_id)).filter((id) => id !== track.id);
  await db.batch([
    db.prepare("DELETE FROM tracks WHERE id = ?").bind(track.id), // versions and their comments cascade
    db.prepare("UPDATE shares SET revoked_at = ? WHERE scope = 'track' AND scope_id = ? AND revoked_at IS NULL").bind(now(), track.id),
    ...positionTracks(db, order),
    db.prepare("UPDATE albums SET updated_at = ? WHERE id = ?").bind(now(), track.album_id),
    db.prepare(SYNC_SINGLE).bind(track.album_id, track.album_id),
  ]);
  return c.json({ versions_deleted: versions.length, files_deleted: await deleteUnusedObjects(c.env, versions) });
});

/**
 * Delete an album with its tracks, versions, comments and upload jobs. Its links and its tracks'
 * links are revoked. Audio no other version uses leaves the bucket, as do uploads that never
 * finished processing (a finished job has already deleted its upload).
 */
api.delete("/albums/:id", async (c) => {
  const db = c.env.DB;
  const album = await db.prepare("SELECT id, artwork_key FROM albums WHERE id = ?").bind(c.req.param("id")).first<{ id: string; artwork_key: string | null }>();
  if (!album) return c.json({ error: "not found" }, 404);
  const [versions, tracks, uploads] = await Promise.all([
    db.prepare("SELECT v.* FROM versions v JOIN tracks t ON t.id = v.track_id WHERE t.album_id = ?").bind(album.id).all<VersionRow>(),
    db.prepare("SELECT COUNT(*) AS n FROM tracks WHERE album_id = ?").bind(album.id).first<{ n: number }>(),
    db.prepare("SELECT key FROM ingest_jobs WHERE album_id = ? AND status != 'done'").bind(album.id).all<{ key: string }>(),
  ]);
  const [revoked] = await db.batch([
    db.prepare("UPDATE shares SET revoked_at = ?1 WHERE revoked_at IS NULL AND ((scope = 'album' AND scope_id = ?2) OR (scope = 'track' AND scope_id IN (SELECT id FROM tracks WHERE album_id = ?2)))")
      .bind(now(), album.id),
    db.prepare("DELETE FROM albums WHERE id = ?").bind(album.id), // tracks, versions, comments and upload jobs cascade
  ]);
  const files = await deleteUnusedObjects(c.env, versions.results);
  await dropArtwork(c.env, album.artwork_key);
  const leftover = uploads.results.map((u) => u.key).filter((k) => UPLOAD_RE.test(k));
  if (leftover.length) {
    await c.env.AUDIO.delete(leftover).catch((err: Error) => console.error(JSON.stringify({ level: "error", message: "upload delete failed", keys: leftover, error: err.message })));
  }
  return c.json({ tracks_deleted: tracks?.n ?? 0, versions_deleted: versions.results.length, files_deleted: files, links_revoked: revoked!.meta.changes });
});

// ---- uploads (R2 multipart through the Worker; no bucket credentials leave Cloudflare) ----

const KEY_RE = /^(audio|originals|artwork)\/[a-f0-9]{64}(\.[a-z0-9]{1,8})?$/;
const UPLOAD_RE = /^uploads\/[0-9a-f-]{36}\/[^/]{1,200}$/;

// Registered as GET: Hono answers HEAD requests from GET handlers (body stripped).
api.get("/objects/*", async (c) => {
  const key = decodeURIComponent(c.req.path.replace(/^\/api\/objects\//, ""));
  const head = await c.env.AUDIO.head(key);
  if (!head) return c.body(null, 404);
  // Existence check for content-addressed keys; the ingest container may fetch a browser upload's bytes.
  if (c.req.method === "HEAD" || !UPLOAD_RE.test(key)) return c.body(null, 200, { "content-length": String(head.size) });
  const obj = await c.env.AUDIO.get(key);
  return obj ? new Response(obj.body, { headers: { "content-length": String(head.size), "content-type": head.httpMetadata?.contentType ?? "application/octet-stream" } }) : c.body(null, 404);
});

api.delete("/objects/*", async (c) => {
  const key = decodeURIComponent(c.req.path.replace(/^\/api\/objects\//, ""));
  if (!UPLOAD_RE.test(key)) return c.json({ error: "only browser uploads can be deleted" }, 400);
  await c.env.AUDIO.delete(key);
  return c.body(null, 204);
});

// ---- browser ingest jobs (uploads processed by the ingest container) -------

api.get("/ingest", async (c) => {
  const albumId = c.req.query("album_id");
  const q = albumId
    ? c.env.DB.prepare("SELECT * FROM ingest_jobs WHERE album_id = ? ORDER BY created_at DESC LIMIT 50").bind(albumId)
    : c.env.DB.prepare("SELECT * FROM ingest_jobs ORDER BY created_at DESC LIMIT 50");
  return c.json((await q.all<JobRow>()).results);
});

api.post("/ingest", async (c) => {
  const body = await c.req.json<{ album_id?: string; key?: string; filename?: string; label?: string; rough?: boolean }>();
  if (!body.album_id || !body.key || !body.filename) return c.json({ error: "album_id, key and filename are required" }, 400);
  if (!UPLOAD_RE.test(body.key)) return c.json({ error: "key must be uploads/<uuid>/<filename>" }, 400);
  const album = await c.env.DB.prepare("SELECT id FROM albums WHERE id = ?").bind(body.album_id).first();
  if (!album) return c.json({ error: "album not found" }, 404);
  if (!(await c.env.AUDIO.head(body.key))) return c.json({ error: "upload not found in bucket" }, 409);
  const job: JobRow = {
    id: crypto.randomUUID(), album_id: body.album_id, key: body.key, filename: body.filename, label: body.label ?? null, rough: body.rough ? 1 : 0, status: "queued", message: null,
    track_id: null, version_id: null, callback_base: c.env.INTERNAL_API_BASE || new URL(c.req.url).origin, created_at: now(), updated_at: now(),
  };
  await c.env.DB.prepare("INSERT INTO ingest_jobs (id, album_id, key, filename, label, rough, status, message, track_id, version_id, callback_base, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(job.id, job.album_id, job.key, job.filename, job.label, job.rough, job.status, job.message, job.track_id, job.version_id, job.callback_base, job.created_at, job.updated_at).run();
  const failure = await dispatchJob(c.env, job);
  if (failure) {
    await markJob(c.env, job.id, "error", failure);
    return c.json({ ...job, status: "error", message: failure }, 502);
  }
  return c.json(job, 202);
});

/** Re-dispatch a job (after a container restart, or to retry a failure). The upload must still be in the bucket. */
api.post("/ingest/:id/retry", async (c) => {
  const job = await c.env.DB.prepare("SELECT * FROM ingest_jobs WHERE id = ?").bind(c.req.param("id")).first<JobRow>();
  if (!job) return c.json({ error: "not found" }, 404);
  if (job.status === "done") return c.json({ error: "job already finished" }, 400);
  if (job.status === "awaiting_file") return c.json({ error: "the file hasn't been handed over yet; finalize it" }, 409);
  if (!(await c.env.AUDIO.head(job.key))) return c.json({ error: "the upload is no longer in the bucket; drop the file again" }, 409);
  if (!job.callback_base) { // jobs created before callback_base existed
    job.callback_base = c.env.INTERNAL_API_BASE || new URL(c.req.url).origin;
    await c.env.DB.prepare("UPDATE ingest_jobs SET callback_base = ? WHERE id = ?").bind(job.callback_base, job.id).run();
  }
  await markJob(c.env, job.id, "queued", null);
  const failure = await dispatchJob(c.env, job);
  if (failure) { await markJob(c.env, job.id, "error", failure); return c.json({ ...job, status: "error", message: failure }, 502); }
  return c.json({ ...job, status: "queued", message: null }, 202);
});

// ---- agent uploads: a presigned PUT straight to R2, then the same job as a browser upload ----

/** The types an agent may upload, by extension; the presigned URL requires exactly this content-type. MP3 and M4A are decoded to WAV by the ingest pipeline. */
const AGENT_TYPES: Record<string, string> = { wav: "audio/wav", wave: "audio/wav", aif: "audio/aiff", aiff: "audio/aiff", flac: "audio/flac", mp3: "audio/mpeg", m4a: "audio/mp4" };

/**
 * Create an upload row awaiting its file, and a presigned PUT URL for its uploads/<uuid>/<filename>
 * key. The URL is good for that key only, PUT only, with that content-type, for an hour. The file
 * is picked up by POST /ingest/:id/finalize, the MCP list_uploads tool, or the cron, whichever runs first.
 */
api.post("/ingest/presigned", async (c) => {
  const env = c.env as Env & { R2_ACCOUNT_ID?: string; R2_BUCKET_NAME?: string; R2_ACCESS_KEY_ID?: string; R2_SECRET_ACCESS_KEY?: string };
  if (!env.R2_ACCOUNT_ID || !env.R2_BUCKET_NAME || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) return c.json({ error: "uploads by URL aren't set up on this server (R2_ACCOUNT_ID, R2_BUCKET_NAME, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY)" }, 503);
  const body = await c.req.json<{ album_id?: string; filename?: string; rough?: boolean; label?: string | null; track_id?: string | null }>();
  if (!body.album_id || !body.filename) return c.json({ error: "album_id and filename are required" }, 400);
  const filename = body.filename.trim();
  // One path segment of printable characters: it becomes part of the key and of the container's temp path.
  if (!/^[^/\\\x00-\x1f\x7f]{1,200}$/.test(filename) || filename.startsWith(".")) return c.json({ error: "filename must be a plain file name (no slashes), up to 200 characters" }, 400);
  const contentType = AGENT_TYPES[filename.split(".").pop()!.toLowerCase()];
  if (!filename.includes(".") || !contentType) return c.json({ error: "filename must end in .wav, .aif, .aiff, .flac, .mp3 or .m4a" }, 400);
  const label = body.label?.trim() || null;
  if (label && label.length > 60) return c.json({ error: "label is at most 60 characters" }, 400);
  const album = await c.env.DB.prepare("SELECT id FROM albums WHERE id = ?").bind(body.album_id).first();
  if (!album) return c.json({ error: "album not found" }, 404);
  if (body.track_id) {
    const track = await c.env.DB.prepare("SELECT album_id FROM tracks WHERE id = ?").bind(body.track_id).first<{ album_id: string }>();
    if (!track) return c.json({ error: "track not found" }, 404);
    if (track.album_id !== body.album_id) return c.json({ error: "that track is in another album" }, 400);
  }
  const id = crypto.randomUUID(), key = `uploads/${crypto.randomUUID()}/${filename}`;
  const expiresAt = new Date(Date.now() + AGENT_UPLOAD_TTL_SECONDS * 1000).toISOString();
  const putUrl = await presignUrl({
    method: "PUT", endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, bucket: env.R2_BUCKET_NAME, key,
    accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, region: "auto",
    expiresSeconds: AGENT_UPLOAD_TTL_SECONDS, headers: { "content-type": contentType },
  });
  await c.env.DB.prepare("INSERT INTO ingest_jobs (id, album_id, key, filename, label, rough, status, message, track_id, version_id, callback_base, created_at, updated_at, expires_at, target_track_id) VALUES (?,?,?,?,?,?,'awaiting_file',?,NULL,NULL,?,?,?,?,?)")
    .bind(id, body.album_id, key, filename, label, body.rough ? 1 : 0, "waiting for the file", c.env.INTERNAL_API_BASE || new URL(c.req.url).origin, now(), now(), expiresAt, body.track_id || null).run();
  return c.json({ upload_id: id, put_url: putUrl, expires_at: expiresAt, max_bytes: AGENT_UPLOAD_MAX_BYTES, required_headers: { "content-type": contentType } }, 201);
});

/** Start an agent upload whose file has landed (idempotent). 409 while the file hasn't arrived. */
api.post("/ingest/:id/finalize", async (c) => {
  const r = await finalizeUpload(c.env, c.req.param("id"));
  if (!r) return c.json({ error: "not found" }, 404);
  if (r.waiting) return c.json({ error: "the file hasn't arrived yet; PUT it to put_url first", expires_at: r.job.expires_at }, 409);
  return c.json(r.job);
});

api.patch("/ingest/:id", async (c) => {
  const body = await c.req.json<{ status?: JobRow["status"]; message?: string; track_id?: string; version_id?: string }>();
  if (body.status && !["queued", "running", "done", "error"].includes(body.status)) return c.json({ error: "bad status" }, 400);
  const sets: string[] = ["updated_at = ?"], vals: unknown[] = [now()];
  for (const k of ["status", "message", "track_id", "version_id"] as const) if (body[k] !== undefined) { sets.push(`${k} = ?`); vals.push(body[k]); }
  // A done job stays done: a repeated run of it (see container.ts) finds its upload gone and would report it failed.
  const r = await c.env.DB.prepare(`UPDATE ingest_jobs SET ${sets.join(", ")} WHERE id = ? AND status != 'done'`).bind(...vals, c.req.param("id")).run();
  if (r.meta.changes) {
    // Uploaded as a rough: mark the version the job made (or matched).
    if (body.version_id) await c.env.DB.prepare("UPDATE versions SET rough = 1 WHERE id = ? AND EXISTS (SELECT 1 FROM ingest_jobs WHERE id = ? AND rough = 1)")
      .bind(body.version_id, c.req.param("id")).run();
    return c.json({ ok: true });
  }
  const exists = await c.env.DB.prepare("SELECT 1 FROM ingest_jobs WHERE id = ?").bind(c.req.param("id")).first();
  return exists ? c.json({ error: "job already finished" }, 409) : c.json({ error: "not found" }, 404);
});

api.post("/uploads", async (c) => {
  const body = await c.req.json<{ key?: string; contentType?: string }>();
  if (!body.key || !(KEY_RE.test(body.key) || UPLOAD_RE.test(body.key))) return c.json({ error: "key must be audio/<sha256>.ext, originals/<sha256>.ext, artwork/<sha256>.ext or uploads/<uuid>/<filename>" }, 400);
  const mpu = await c.env.AUDIO.createMultipartUpload(body.key, { httpMetadata: { contentType: body.contentType ?? "application/octet-stream" } });
  return c.json({ key: mpu.key, uploadId: mpu.uploadId }, 201);
});

api.put("/uploads/part", async (c) => {
  const key = c.req.query("key"), uploadId = c.req.query("uploadId"), part = Number(c.req.query("part"));
  if (!key || !uploadId || !Number.isInteger(part) || part < 1) return c.json({ error: "key, uploadId and part are required" }, 400);
  const max = Number(c.env.MAX_PART_BYTES);
  const len = Number(c.req.header("content-length"));
  if (!Number.isFinite(len) || len <= 0) return c.json({ error: "content-length is required" }, 411);
  if (len > max) return c.json({ error: `part exceeds ${max} bytes` }, 413);
  const mpu = c.env.AUDIO.resumeMultipartUpload(key, uploadId);
  const body = c.req.raw.body;
  if (!body) return c.json({ error: "empty body" }, 400);
  // The incoming request body is a stream of known length (content-length), which R2 accepts as-is.
  const uploaded = await mpu.uploadPart(part, body);
  return c.json({ partNumber: uploaded.partNumber, etag: uploaded.etag });
});

api.post("/uploads/complete", async (c) => {
  const body = await c.req.json<{ key?: string; uploadId?: string; parts?: { partNumber: number; etag: string }[] }>();
  if (!body.key || !body.uploadId || !body.parts?.length) return c.json({ error: "key, uploadId and parts are required" }, 400);
  const mpu = c.env.AUDIO.resumeMultipartUpload(body.key, body.uploadId);
  const obj = await mpu.complete(body.parts);
  return c.json({ key: obj.key, size: obj.size, etag: obj.httpEtag });
});

api.post("/uploads/abort", async (c) => {
  const body = await c.req.json<{ key?: string; uploadId?: string }>();
  if (!body.key || !body.uploadId) return c.json({ error: "key and uploadId are required" }, 400);
  await c.env.AUDIO.resumeMultipartUpload(body.key, body.uploadId).abort();
  return c.body(null, 204);
});

// ---- shares (admin) --------------------------------------------------------

interface ShareInput {
  scope: "album" | "track"; scope_id: string; label?: string;
  allow_download?: boolean; download_format?: "original" | "flac" | "both";
  expires_at?: string | null; password?: string | null;
  /** The link's preview-card title; blank or absent: the default wording. */
  preview_title?: string | null;
}
const PREVIEW_TITLE_MAX = 120;

const publicShare = (s: ShareRow) => {
  const { token_hash: _t, token_enc, password_hash, ...rest } = s;
  return { ...rest, has_password: !!password_hash, link_available: !!token_enc };
};

api.post("/shares", async (c) => {
  const body = await c.req.json<Partial<ShareInput>>();
  if (body.scope !== "album" && body.scope !== "track") return c.json({ error: "scope must be album or track" }, 400);
  if (!body.scope_id) return c.json({ error: "scope_id is required" }, 400);
  const exists = await c.env.DB.prepare(`SELECT id FROM ${body.scope === "album" ? "albums" : "tracks"} WHERE id = ?`).bind(body.scope_id).first();
  if (!exists) return c.json({ error: `${body.scope} not found` }, 404);
  if (body.expires_at && Number.isNaN(Date.parse(body.expires_at))) return c.json({ error: "expires_at must be ISO-8601" }, 400);
  const format = body.download_format ?? "both"; // "original" means WAV (rebuilt from the FLAC)
  if (!["original", "flac", "both"].includes(format)) return c.json({ error: "download_format must be original, flac or both" }, 400);
  const token = newToken();
  const share: ShareRow = {
    id: crypto.randomUUID(), token_hash: await sha256Hex(token), token_enc: await encryptToken(c.env.SHARE_SECRET, token), scope: body.scope, scope_id: body.scope_id, label: body.label ?? null,
    allow_download: body.allow_download ? 1 : 0, download_format: format,
    password_hash: body.password ? await hashPassword(body.password) : null,
    expires_at: body.expires_at ? new Date(body.expires_at).toISOString() : null, revoked_at: null, created_at: now(),
    preview_title: body.preview_title?.trim() || null,
  };
  if ((share.preview_title?.length ?? 0) > PREVIEW_TITLE_MAX) return c.json({ error: `preview title is at most ${PREVIEW_TITLE_MAX} characters` }, 400);
  await c.env.DB.prepare(
    "INSERT INTO shares (id, token_hash, token_enc, scope, scope_id, label, allow_download, download_format, password_hash, expires_at, revoked_at, created_at, preview_title) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).bind(share.id, share.token_hash, share.token_enc, share.scope, share.scope_id, share.label, share.allow_download, share.download_format, share.password_hash, share.expires_at, share.revoked_at, share.created_at, share.preview_title).run();
  // The token is returned exactly once. It is not stored.
  const base = c.env.PUBLIC_BASE_URL || new URL(c.req.url).origin;
  return c.json({ ...publicShare(share), token, url: `${base}/s/${token}` }, 201);
});

api.get("/shares", async (c) => {
  const scopeId = c.req.query("scope_id");
  const q = scopeId
    // The shares behind collaborators' players aren't links anyone was given: not listed (see Collaborators).
    ? c.env.DB.prepare("SELECT * FROM shares WHERE scope_id = ? AND collaborator_id IS NULL ORDER BY created_at DESC").bind(scopeId)
    : c.env.DB.prepare("SELECT * FROM shares WHERE collaborator_id IS NULL ORDER BY created_at DESC");
  return c.json((await q.all<ShareRow>()).results.map(publicShare));
});

/** Change a live share's settings. The token never changes, so the link people already have keeps working with the new rules. */
api.patch("/shares/:id", async (c) => {
  const s = await c.env.DB.prepare("SELECT * FROM shares WHERE id = ?").bind(c.req.param("id")).first<ShareRow>();
  if (!s) return c.json({ error: "not found" }, 404);
  if (s.revoked_at) return c.json({ error: "this link is revoked" }, 410);
  const body = await c.req.json<Partial<Omit<ShareInput, "scope" | "scope_id">> & { label?: string | null }>();
  if ("label" in body) s.label = body.label?.trim() || null;
  if ("preview_title" in body) {
    s.preview_title = body.preview_title?.trim() || null;
    if ((s.preview_title?.length ?? 0) > PREVIEW_TITLE_MAX) return c.json({ error: `preview title is at most ${PREVIEW_TITLE_MAX} characters` }, 400);
  }
  if ("allow_download" in body) s.allow_download = body.allow_download ? 1 : 0;
  if (body.download_format !== undefined) {
    if (!["original", "flac", "both"].includes(body.download_format)) return c.json({ error: "download_format must be original, flac or both" }, 400);
    s.download_format = body.download_format;
  }
  if ("expires_at" in body) {
    if (body.expires_at && Number.isNaN(Date.parse(body.expires_at))) return c.json({ error: "expires_at must be ISO-8601" }, 400);
    s.expires_at = body.expires_at ? new Date(body.expires_at).toISOString() : null;
  }
  // password: a string sets a new one, null removes it, absent leaves it alone. Either change invalidates existing unlocks.
  if ("password" in body) s.password_hash = body.password ? await hashPassword(body.password) : null;
  await c.env.DB.prepare("UPDATE shares SET label = ?, allow_download = ?, download_format = ?, password_hash = ?, expires_at = ?, preview_title = ? WHERE id = ?")
    .bind(s.label, s.allow_download, s.download_format, s.password_hash, s.expires_at, s.preview_title, s.id).run();
  return c.json(publicShare(s));
});

/** The full link for an existing share (decrypted on demand; never listed). */
api.get("/shares/:id/link", async (c) => {
  const s = await c.env.DB.prepare("SELECT * FROM shares WHERE id = ?").bind(c.req.param("id")).first<ShareRow>();
  if (!s) return c.json({ error: "not found" }, 404);
  if (s.revoked_at) return c.json({ error: "this link is revoked" }, 410);
  if (!s.token_enc) return c.json({ error: "this link was created before links became recoverable; create a new one" }, 404);
  const token = await decryptToken(c.env.SHARE_SECRET, s.token_enc);
  if (!token) return c.json({ error: "could not decrypt the link" }, 500);
  const base = c.env.PUBLIC_BASE_URL || new URL(c.req.url).origin;
  return c.json({ url: `${base}/s/${token}` });
});

api.post("/shares/:id/revoke", async (c) => {
  const res = await c.env.DB.prepare("UPDATE shares SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(now(), c.req.param("id")).run();
  return res.meta.changes ? c.json({ ok: true }) : c.json({ error: "not found or already revoked" }, 404);
});

api.get("/shares/:id/events", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT kind, version_id, ip_hash, at, via FROM events WHERE share_id = ? ORDER BY at DESC LIMIT 500").bind(c.req.param("id")).all();
  return c.json(results);
});

/** The album's Activity view: every link to it or one of its tracks (collaborators' players included,
 *  named by who they are), its deliverables links, and their events, newest first. The app counts them. */
const ACTIVITY_LIMIT = 20000;
api.get("/albums/:id/activity", async (c) => {
  const album = await c.env.DB.prepare("SELECT id FROM albums WHERE id = ?").bind(c.req.param("id")).first<{ id: string }>();
  if (!album) return c.json({ error: "not found" }, 404);
  const db = c.env.DB;
  const inAlbum = "(s.scope = 'album' AND s.scope_id = ?1) OR (s.scope = 'track' AND s.scope_id IN (SELECT id FROM tracks WHERE album_id = ?1))";
  const [shares, links, events] = await Promise.all([
    db.prepare(`SELECT s.id, s.scope, s.scope_id, s.label, s.revoked_at, s.created_at, s.collaborator_id,
                       COALESCE(co.name, co.email) AS collaborator
                  FROM shares s LEFT JOIN collaborators co ON co.id = s.collaborator_id WHERE ${inAlbum} ORDER BY s.created_at`).bind(album.id).all(),
    db.prepare("SELECT id, track_id, label FROM deliverable_links WHERE album_id = ?").bind(album.id).all(),
    db.prepare(`SELECT e.share_id, e.kind, e.version_id, e.ip_hash, e.at, e.via, e.country, e.region, e.city, e.device
                  FROM events e JOIN shares s ON s.id = e.share_id WHERE ${inAlbum} ORDER BY e.at DESC LIMIT ${ACTIVITY_LIMIT}`).bind(album.id).all(),
  ]);
  return c.json({ shares: shares.results, links: links.results, events: events.results, truncated: events.results.length === ACTIVITY_LIMIT });
});

// ---- comments (admin) ------------------------------------------------------

async function getVersion(db: D1Database, id: string) {
  return db.prepare("SELECT * FROM versions WHERE id = ?").bind(id).first<VersionRow>();
}

api.get("/versions/:id/comments", async (c) => {
  const v = await getVersion(c.env.DB, c.req.param("id"));
  if (!v) return c.json({ error: "version not found" }, 404);
  return c.json(await listComments(c.env.DB, v.id));
});

api.post("/versions/:id/comments", async (c) => {
  const v = await getVersion(c.env.DB, c.req.param("id"));
  if (!v) return c.json({ error: "version not found" }, 404);
  const input = await c.req.json<CommentInput>().catch(() => ({} as CommentInput));
  const valid = await validateComment(c.env.DB, v, input);
  if (!valid.ok) return c.json({ error: valid.error }, 400);
  return c.json(await insertComment(c.env.DB, v, valid, null), 201);
});

api.post("/comments/:id/resolve", async (c) => {
  const body = await c.req.json<{ resolved?: boolean }>().catch(() => ({} as { resolved?: boolean }));
  const ok = await setResolved(c.env.DB, c.req.param("id"), body.resolved !== false);
  return ok ? c.json({ ok: true }) : c.json({ error: "not found or not a top-level comment" }, 404);
});

api.delete("/comments/:id", async (c) => {
  // Replies go with their parent via ON DELETE CASCADE.
  const r = await c.env.DB.prepare("DELETE FROM comments WHERE id = ?").bind(c.req.param("id")).run();
  return r.meta.changes ? c.body(null, 204) : c.json({ error: "not found" }, 404);
});

/**
 * Copy comments onto this version from another version of the same track.
 * Defaults: from the previous version number, unresolved only.
 */
api.post("/versions/:id/carry-forward", async (c) => {
  const to = await getVersion(c.env.DB, c.req.param("id"));
  if (!to) return c.json({ error: "version not found" }, 404);
  const body = await c.req.json<{ from_version_id?: string; unresolved_only?: boolean }>().catch(() => ({} as { from_version_id?: string; unresolved_only?: boolean }));
  const from = body.from_version_id
    ? await getVersion(c.env.DB, body.from_version_id)
    : await c.env.DB.prepare("SELECT * FROM versions WHERE track_id = ? AND version_number < ? ORDER BY version_number DESC LIMIT 1").bind(to.track_id, to.version_number).first<VersionRow>();
  if (!from) return c.json({ error: "no source version" }, 404);
  if (from.track_id !== to.track_id) return c.json({ error: "source version is on a different track" }, 400);
  if (from.id === to.id) return c.json({ error: "source and target are the same version" }, 400);
  const result = await carryForward(c.env.DB, from, to, body.unresolved_only !== false);
  return c.json({ from_version: from.version_number, to_version: to.version_number, ...result });
});
