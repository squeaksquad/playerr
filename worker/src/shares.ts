// Share tokens and the public share surface.
//
// A share token is 16 random bytes, base64url. Only its SHA-256 is stored.
// Every public request re-resolves the token, so revocation and expiry take
// effect on the next Range request, mid-stream if need be.

import { Hono } from "hono";
import { cors } from "hono/cors";
import { makeZip, predictLength } from "client-zip";
import { now, type AlbumRow, type TrackRow, type VersionRow } from "./db.ts";
import { checkMemberSession } from "./auth.ts";
import { notifyApproval, notifyDeliverables, notifyTrackApproval } from "./notify.ts";
import { albumLinks, type CollaboratorRow, type LinkRow } from "./collaborators.ts";
import { wavSize, wavStream, wavSupported } from "./wav.ts";
import { insertComment, listComments, MAX_AUTHOR, setResolved, validateComment, type CommentInput } from "./comments.ts";

export interface ShareRow {
  id: string; token_hash: string; token_enc: string | null; scope: "album" | "track"; scope_id: string; label: string | null;
  allow_download: number; download_format: "original" | "flac" | "both"; password_hash: string | null;
  expires_at: string | null; revoked_at: string | null; created_at: string;
  preview_title: string | null;
  /** The share behind a signed-in collaborator's player (migration 0025): can't approve; never listed. */
  collaborator_id?: string | null;
}

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export async function sha256Hex(s: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

export function newToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return b64url(bytes);
}

// ---- token at rest: AES-GCM under a key derived from SHARE_SECRET ----
// Lets the admin page copy a link again. The database alone cannot decrypt.

async function tokenKey(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(`share-token:${secret}`));
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
export async function encryptToken(secret: string, token: string): Promise<string> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await tokenKey(secret), enc.encode(token)));
  return `${b64url(iv)}.${b64url(ct)}`;
}
export async function decryptToken(secret: string, stored: string): Promise<string | null> {
  const [ivB, ctB] = stored.split(".");
  if (!ivB || !ctB) return null;
  const from = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: from(ivB) }, await tokenKey(secret), from(ctB));
    return new TextDecoder().decode(pt);
  } catch { return null; }
}

// ---- passwords (PBKDF2-SHA256) ----

const PBKDF2_ITER = 100_000;

export async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITER }, key, 256);
  return `pbkdf2$${PBKDF2_ITER}$${b64url(salt)}$${hex(bits)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, iterStr, saltB64, hashHex] = stored.split("$");
  if (scheme !== "pbkdf2" || !iterStr || !saltB64 || !hashHex) return false;
  const salt = Uint8Array.from(atob(saltB64.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: Number(iterStr) }, key, 256);
  const a = enc.encode(hex(bits)), b = enc.encode(hashHex);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

// ---- unlock proofs: HMAC(share id + password hash) with SHARE_SECRET, presented after a password check.
// Binding the proof to the stored hash means changing or removing the password invalidates every earlier unlock. ----

async function hmacKey(secret: string) {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
export async function makeUnlock(secret: string, share: Pick<ShareRow, "id" | "password_hash">): Promise<string> {
  return hex(await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(`unlock:${share.id}:${share.password_hash ?? ""}`)));
}
export async function checkUnlock(secret: string, share: Pick<ShareRow, "id" | "password_hash">, presented: string | undefined): Promise<boolean> {
  if (!presented) return false;
  const a = enc.encode(await makeUnlock(secret, share)), b = enc.encode(presented);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

// ---- resolution ----

export type ShareState = { ok: true; share: ShareRow } | { ok: false; status: 404 | 410 | 401; error: string };

/** `ignorePassword`: for what a link's preview card shows (its artwork), which password links show like any other. */
export async function resolveShare(env: Env, token: string, unlock: string | undefined, ignorePassword = false): Promise<ShareState> {
  if (!/^[A-Za-z0-9_-]{20,24}$/.test(token)) return { ok: false, status: 404, error: "not found" };
  const share = await env.DB.prepare("SELECT * FROM shares WHERE token_hash = ?").bind(await sha256Hex(token)).first<ShareRow>();
  if (!share) return { ok: false, status: 404, error: "not found" };
  if (share.revoked_at) return { ok: false, status: 410, error: "this link has been revoked" };
  if (share.expires_at && share.expires_at <= now()) return { ok: false, status: 410, error: "this link has expired" };
  if (share.password_hash && !ignorePassword && !(await checkUnlock(env.SHARE_SECRET, share, unlock))) return { ok: false, status: 401, error: "password required" };
  return { ok: true, share };
}

/** A version the share is allowed to reach, or null. */
export async function versionInScope(env: Env, share: ShareRow, versionId: string): Promise<(VersionRow & { album_id: string }) | null> {
  const v = await env.DB.prepare("SELECT v.*, t.album_id FROM versions v JOIN tracks t ON t.id = v.track_id WHERE v.id = ?")
    .bind(versionId).first<VersionRow & { album_id: string }>();
  if (!v) return null;
  if (share.scope === "album" && v.album_id !== share.scope_id) return null;
  if (share.scope === "track" && v.track_id !== share.scope_id) return null;
  return v;
}

/** What players call each version: roughs are "Rough" (or "Rough N"), the rest v1, v2… counted without them.
 *  Same rule as the engine's versionTags(). */
function versionTags(versions: Pick<VersionRow, "id" | "version_number" | "rough">[]): Map<string, string> {
  const sorted = [...versions].sort((a, b) => a.version_number - b.version_number);
  const roughs = sorted.filter((v) => v.rough).length;
  const tags = new Map<string, string>();
  let r = 0, n = 0;
  for (const v of sorted) tags.set(v.id, v.rough ? (roughs > 1 ? `Rough ${++r}` : "Rough") : `v${++n}`);
  return tags;
}

/** Title, description and whether to show the album artwork, for a share link's preview card.
 *  The link's own preview title wins, else "<name> · <newest version>". Password links preview like
 *  any other (the password guards listening, not the name); dead links say so. No event is logged. */
export async function shareCard(env: Env, token: string): Promise<{ title: string; description: string; artwork: boolean } | null> {
  if (!/^[A-Za-z0-9_-]{20,24}$/.test(token)) return null;
  const share = await env.DB.prepare("SELECT * FROM shares WHERE token_hash = ?").bind(await sha256Hex(token)).first<ShareRow>();
  if (!share) return null;
  if (share.revoked_at || (share.expires_at && share.expires_at <= now())) return { title: "Link no longer active", description: "This Playerr link has been revoked or has expired.", artwork: false };
  const m = await manifest(env, share);
  if (!m?.album) return null;
  const withVersions = m.tracks.filter((t) => t.versions.length);
  const n = withVersions.length;
  const description = share.scope === "track"
    ? `From “${m.album.title}” · lossless review link`
    : `${n} ${n === 1 ? "track" : "tracks"}${share.label ? ` · ${share.label}` : ""} · lossless review link`;
  const fullDescription = share.password_hash ? `${description} · password protected` : description;
  const artwork = m.album.has_artwork;
  if (share.preview_title) return { title: share.preview_title, description: fullDescription, artwork };
  // Default: the name and the newest version, e.g. "Not the Hardest Part · v2". A track link or a
  // one-track album names the track; a longer album names itself and its most recent upload's version.
  type V = { id: string; version_number: number; rough: number; created_at: string };
  let newest: { tag: string; created_at: string } | null = null;
  for (const t of withVersions) {
    const vs = t.versions as unknown as V[];
    const tags = versionTags(vs);
    for (const v of vs) if (!newest || v.created_at > newest.created_at) newest = { tag: tags.get(v.id)!, created_at: v.created_at };
  }
  const name = share.scope === "track" || n === 1 ? (withVersions[0] ?? m.tracks[0])?.title ?? m.album.title : m.album.title;
  return { title: newest ? `${name} · ${newest.tag}` : name, description: fullDescription, artwork };
}

/** "iPhone · Safari": the device and browser a user agent names, roughly; null when it names neither. */
export function deviceOf(ua: string | undefined): string | null {
  if (!ua) return null;
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /CrOS/.test(ua) ? "ChromeOS"
    : /Macintosh|Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : null;
  const browser = /Edg(e|A|iOS)?\//.test(ua) ? "Edge" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /OPR\/|Opera/.test(ua) ? "Opera"
    : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : null;
  return os && browser ? `${os} · ${browser}` : os ?? browser;
}

/** `via`: "zip" for a file sent inside a Download all zip (migration 0023), "link:<id>" for a collaborator's deliverables link,
 *  on a play (reported by the share page, POST /play) "start" for the track's first version heard and "ab" for one switched to
 *  after it. Plays with no `via` are older ones, logged per audio request, which overcounts.
 *  The IP is kept only as a salted hash (for counting listeners); the area is Cloudflare's guess at country, region and city (0028). */
export async function logEvent(env: Env, share: ShareRow, kind: "open" | "play" | "download" | "deliverables", versionId: string | null, req: Request, via: "zip" | "start" | "ab" | `link:${string}` | null = null) {
  const ip = req.headers.get("cf-connecting-ip");
  const ipHash = ip ? (await sha256Hex(`${ip}:${env.SHARE_SECRET}`)).slice(0, 32) : null;
  const cf = (req.cf ?? {}) as { country?: string; region?: string; city?: string };
  await env.DB.prepare("INSERT INTO events (share_id, kind, version_id, ip_hash, at, via, country, region, city, device) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .bind(share.id, kind, versionId, ipHash, now(), via, cf.country ?? null, cf.region ?? null, cf.city ?? null, deviceOf(req.headers.get("user-agent") ?? undefined)).run();
}

// ---- public manifest ----

const PUBLIC_VERSION_FIELDS = [
  "id", "track_id", "version_number", "rough", "label", "notes", "original_filename", "original_bytes", "flac_bytes",
  "sample_rate", "bit_depth", "channels", "duration_samples",
  "integrated_lufs", "loudness_range", "true_peak_dbtp", "sample_peak_dbfs", "pcm_md5", "created_at", "peaks",
] as const;

function publicVersion(v: VersionRow) {
  const out: Record<string, unknown> = {};
  for (const k of PUBLIC_VERSION_FIELDS) out[k] = v[k];
  return out;
}

/** Full deliverables live outside Playerr. Only links that allow downloads see
 *  any of this, and the link itself only once the album is approved. Album links
 *  can approve (with or without a deliverables link set yet); a track link waits
 *  for an album link (or the admin) to do it. */
function deliverablesState(share: ShareRow, album: AlbumRow) {
  const downloads = !!share.allow_download;
  const approved = !!album.approved_at;
  return {
    deliverables_url: downloads && approved ? album.deliverables_url : null,
    deliverables_label: album.deliverables_label ?? null,
    approval: downloads && approved ? { approved_at: album.approved_at, approved_by: album.approved_by } : null,
    // Approving doesn't wait for the deliverables link: the client can approve first, and ask to be emailed.
    // A single's track link can approve it too: the track is the whole release.
    can_approve: downloads && !approved && !share.collaborator_id && (share.scope === "album" || !!album.single),
    /** No deliverables link yet: the page offers "email me when they're ready". */
    deliverables_pending: downloads && !album.deliverables_url,
  };
}

/** A track's own deliverables (not on a single, whose track is the album): its link on the
 *  card once the track is approved; until it has one, "email me" on an approved track,
 *  until the album is approved (then the album's own link, or its "email me", covers it). */
export function trackDeliverablesState(share: ShareRow, album: AlbumRow, t: TrackRow) {
  const on = !!share.allow_download && !album.single && !!t.approved_at;
  return {
    deliverables_url: on && t.deliverables_url ? t.deliverables_url : null,
    deliverables_label: t.deliverables_label ?? null,
    deliverables_pending: on && !t.deliverables_url && !album.approved_at,
  };
}

export async function manifest(env: Env, share: ShareRow) {
  let album: AlbumRow | null;
  let tracks: TrackRow[];
  if (share.scope === "album") {
    album = await env.DB.prepare("SELECT * FROM albums WHERE id = ?").bind(share.scope_id).first<AlbumRow>();
    if (!album) return null;
    tracks = (await env.DB.prepare("SELECT * FROM tracks WHERE album_id = ? ORDER BY position").bind(album.id).all<TrackRow>()).results;
  } else {
    const track = await env.DB.prepare("SELECT * FROM tracks WHERE id = ?").bind(share.scope_id).first<TrackRow>();
    if (!track) return null;
    album = await env.DB.prepare("SELECT * FROM albums WHERE id = ?").bind(track.album_id).first<AlbumRow>();
    tracks = [track];
  }
  const ids = tracks.map((t) => t.id);
  const versions = ids.length
    ? (await env.DB.prepare(`SELECT * FROM versions WHERE track_id IN (${ids.map(() => "?").join(",")}) ORDER BY version_number`).bind(...ids).all<VersionRow>()).results
    : [];
  const counts = new Map<string, { total: number; open: number }>();
  if (versions.length) {
    const vids = versions.map((v) => v.id);
    const rows = (await env.DB.prepare(
      `SELECT version_id, COUNT(*) AS total, SUM(CASE WHEN parent_id IS NULL AND resolved = 0 THEN 1 ELSE 0 END) AS open FROM comments WHERE version_id IN (${vids.map(() => "?").join(",")}) GROUP BY version_id`,
    ).bind(...vids).all<{ version_id: string; total: number; open: number }>()).results;
    for (const r of rows) counts.set(r.version_id, { total: r.total, open: r.open });
  }
  // Collaborators' deliverables links: the album's once it's approved, a track's once that track is (downloads on).
  const links = album ? await albumLinks(env, album.id) : [];
  const shown = (l: (typeof links)[number]) => ({ id: l.id, label: l.label, url: l.url, by: l.by_name });
  const collab = share.collaborator_id
    ? await env.DB.prepare("SELECT * FROM collaborators WHERE id = ?").bind(share.collaborator_id).first<CollaboratorRow>() : null;
  return {
    share: { id: share.id, scope: share.scope, label: share.label, allow_download: !!share.allow_download, download_format: share.download_format, expires_at: share.expires_at,
      /** This is a collaborator's private link: their name and whether they may add links. */
      collaborator: collab ? { name: collab.name, email: collab.email, can_add_links: !!collab.can_add_links } : null },
    /** A collaborator's own links, whatever the approvals, for their panel. */
    my_links: collab?.can_add_links ? links.filter((l) => l.collaborator_id === collab.id).map((l) => ({ id: l.id, track_id: l.track_id, label: l.label, url: l.url })) : [],
    album: album ? {
      id: album.id, slug: album.slug, title: album.title, artist: album.artist, has_artwork: !!album.artwork_key,
      single: !!album.single,
      ...deliverablesState(share, album),
      links: share.allow_download && album.approved_at ? links.filter((l) => !l.track_id).map(shown) : [],
    } : null,
    // Track approvals: shown on every link (not a collaborator's); a client can approve or take one back until the album is approved.
    can_approve_tracks: !!album && !album.approved_at && !share.collaborator_id,
    tracks: tracks.map((t) => ({
      id: t.id, position: t.position, title: t.title,
      approval: t.approved_at ? { version_id: t.approved_version_id ?? null, approved_at: t.approved_at, approved_by: t.approved_by ?? null } : null,
      ...(album ? trackDeliverablesState(share, album, t) : { deliverables_url: null, deliverables_label: null, deliverables_pending: false }),
      links: share.allow_download && t.approved_at && album && !album.single ? links.filter((l) => l.track_id === t.id).map(shown) : [],
      versions: versions.filter((v) => v.track_id === t.id).map((v) => ({ ...publicVersion(v), comments: counts.get(v.id) ?? { total: 0, open: 0 } })),
    })),
  };
}

// ---- Range streaming from R2 ----

/** Parse a single-range `Range` header against a known size. Returns null for "no/invalid range" (serve full). */
export function parseRange(header: string | undefined, size: number): { offset: number; end: number } | "unsatisfiable" | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, a, b] = m;
  if (a === "" && b === "") return null;
  if (a === "") { // suffix: last N bytes
    const n = Math.min(Number(b), size);
    if (n === 0) return "unsatisfiable";
    return { offset: size - n, end: size - 1 };
  }
  const offset = Number(a);
  if (offset >= size) return "unsatisfiable";
  const end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  if (end < offset) return "unsatisfiable";
  return { offset, end };
}

/** Stream an R2 object honouring a Range header. Content-addressed keys never change, so no If-Range dance. */
export async function streamObject(env: Env, key: string, rangeHeader: string | undefined, contentType: string, extraHeaders: Record<string, string> = {}, headOnly = false): Promise<Response> {
  const head = await env.AUDIO.head(key);
  if (!head) return new Response("object missing", { status: 404 });
  const base: Record<string, string> = {
    "accept-ranges": "bytes", "content-type": contentType, "etag": head.httpEtag, "cache-control": "private, no-store", ...extraHeaders,
  };
  if (headOnly) return new Response(null, { status: 200, headers: { ...base, "content-length": String(head.size) } });
  const range = parseRange(rangeHeader, head.size);
  if (range === "unsatisfiable") return new Response(null, { status: 416, headers: { ...base, "content-range": `bytes */${head.size}` } });
  if (range) {
    const obj = await env.AUDIO.get(key, { range: { offset: range.offset, length: range.end - range.offset + 1 } });
    if (!obj) return new Response("object missing", { status: 404 });
    return new Response(obj.body, {
      status: 206,
      headers: { ...base, "content-range": `bytes ${range.offset}-${range.end}/${head.size}`, "content-length": String(range.end - range.offset + 1) },
    });
  }
  const obj = await env.AUDIO.get(key);
  if (!obj) return new Response("object missing", { status: 404 });
  return new Response(obj.body, { status: 200, headers: { ...base, "content-length": String(head.size) } });
}

// ---- public routes: /s/:token/... ----

export const publicShare = new Hono<{ Bindings: Env }>();

// The player is served by this Worker in production; CORS is for the dev
// setup where it runs on another port. Tokens are the authorisation, not origin.
publicShare.use("*", cors({
  origin: "*", allowMethods: ["GET", "POST", "DELETE", "HEAD", "OPTIONS"],
  allowHeaders: ["content-type", "range", "x-playerr-unlock"],
  exposeHeaders: ["content-range", "content-length", "accept-ranges", "etag"],
}));

publicShare.use("*", async (c, next) => {
  const ip = c.req.header("cf-connecting-ip") ?? "local";
  const streaming = /^\/s\/[^/]+\/(audio\/|download\/|download-all)/.test(new URL(c.req.url).pathname);
  const limiter = streaming ? c.env.AUDIO_RL : c.env.SHARE_RL;
  const { success } = await limiter.limit({ key: streaming ? `audio:${ip}` : ip });
  if (!success) return c.json({ error: "too many requests" }, 429, { "retry-after": "5" });
  await next();
});

const unlockOf = (c: { req: { header(n: string): string | undefined; query(n: string): string | undefined } }) =>
  c.req.header("x-playerr-unlock") ?? c.req.query("unlock");

// `/s/:token` is the page a client opens; the app is served there (see index.ts).
// The data lives at `/s/:token/manifest`.
publicShare.get("/:token/manifest", async (c) => {
  const r = await resolveShare(c.env, c.req.param("token"), unlockOf(c));
  if (!r.ok) return c.json({ error: r.error, needs_password: r.status === 401 }, r.status);
  const m = await manifest(c.env, r.share);
  if (!m) return c.json({ error: "not found" }, 404);
  c.executionCtx.waitUntil(logEvent(c.env, r.share, "open", null, c.req.raw));
  return c.json(m);
});

/** The album's artwork, for the player, the lock screen and the link's preview card. Token, revocation
 *  and expiry are checked as for audio; not the password, since previews show the same as for any link. */
publicShare.get("/:token/artwork", async (c) => {
  const r = await resolveShare(c.env, c.req.param("token"), undefined, true);
  if (!r.ok) return c.json({ error: r.error }, r.status);
  const albumId = r.share.scope === "album" ? r.share.scope_id
    : (await c.env.DB.prepare("SELECT album_id FROM tracks WHERE id = ?").bind(r.share.scope_id).first<{ album_id: string }>())?.album_id;
  const album = albumId ? await c.env.DB.prepare("SELECT artwork_key FROM albums WHERE id = ?").bind(albumId).first<{ artwork_key: string | null }>() : null;
  if (!album?.artwork_key) return c.json({ error: "no artwork" }, 404);
  const obj = await c.env.AUDIO.get(album.artwork_key);
  if (!obj) return c.json({ error: "no artwork" }, 404);
  // Short private caching: revoking the link should stop the image soon, not in a day.
  return new Response(obj.body, { headers: { "content-type": obj.httpMetadata?.contentType ?? "image/jpeg", "cache-control": "private, max-age=300", "etag": obj.httpEtag } });
});

publicShare.post("/:token/unlock", async (c) => {
  const token = c.req.param("token");
  const share = await c.env.DB.prepare("SELECT * FROM shares WHERE token_hash = ?").bind(await sha256Hex(token)).first<ShareRow>();
  if (!share || share.revoked_at) return c.json({ error: "not found" }, 404);
  if (!share.password_hash) return c.json({ unlock: null });
  const body = await c.req.json<{ password?: string }>().catch(() => ({} as { password?: string }));
  if (!body.password || !(await verifyPassword(body.password, share.password_hash))) return c.json({ error: "wrong password" }, 401);
  return c.json({ unlock: await makeUnlock(c.env.SHARE_SECRET, share) });
});

publicShare.get("/:token/audio/:versionId", async (c) => {
  const r = await resolveShare(c.env, c.req.param("token"), unlockOf(c));
  if (!r.ok) return c.json({ error: r.error }, r.status);
  const v = await versionInScope(c.env, r.share, c.req.param("versionId"));
  if (!v) return c.json({ error: "not found" }, 404);
  const rangeHeader = c.req.header("range");
  const headOnly = c.req.method === "HEAD"; // Hono routes HEAD here; answer with headers only
  // No play is logged here: the player opens every version of a track at once (for A/B) and saves the
  // next track ahead, so requests say nothing about listening. The share page reports plays (POST /play).
  return streamObject(c.env, v.flac_key, rangeHeader, "audio/flac", {}, headOnly);
});

/** The share page started playing a version: the first version heard of a track it moved to, or
 *  `{switched: true}` another version of that track the listener switched to (A/B), once each. */
publicShare.post("/:token/play", async (c) => {
  const r = await resolveShare(c.env, c.req.param("token"), unlockOf(c));
  if (!r.ok) return c.json({ error: r.error }, r.status);
  const body = await c.req.json<{ version_id?: string; switched?: boolean }>().catch(() => ({} as { version_id?: string; switched?: boolean }));
  const v = body.version_id ? await versionInScope(c.env, r.share, body.version_id) : null;
  if (!v) return c.json({ error: "not found" }, 404);
  c.executionCtx.waitUntil(logEvent(c.env, r.share, "play", v.id, c.req.raw, body.switched ? "ab" : "start"));
  return c.body(null, 204);
});

publicShare.get("/:token/download/:versionId", async (c) => {
  const r = await resolveShare(c.env, c.req.param("token"), unlockOf(c));
  if (!r.ok) return c.json({ error: r.error }, r.status);
  if (!r.share.allow_download) return c.json({ error: "downloads are not enabled for this link" }, 403);
  const v = await versionInScope(c.env, r.share, c.req.param("versionId"));
  if (!v) return c.json({ error: "not found" }, 404);
  const format = downloadFormat(c.req.query("format"), r.share, v);
  if (!format) return c.json({ error: `this link offers ${offered(r.share).join(" and ")} only` }, 403);
  const rangeHeader = c.req.header("range");
  const headOnly = c.req.method === "HEAD";
  if (!headOnly && (!rangeHeader || /^bytes=0-/.test(rangeHeader))) c.executionCtx.waitUntil(logEvent(c.env, r.share, "download", v.id, c.req.raw));
  const filename = downloadName(v, format);
  const safe = filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  const disposition = { "content-disposition": `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(filename)}` };
  if (format === "wav") {
    // Rebuilt from the FLAC; no Range support, so a resumed download starts over.
    const headers = { ...disposition, "content-type": "audio/wav", "cache-control": "private, no-store", "content-length": String(wavSize(v)) };
    if (headOnly) return new Response(null, { headers });
    return new Response(wavStream(c.env, v, (p) => c.executionCtx.waitUntil(p)), { headers });
  }
  if (format === "original") {
    const ext = v.original_filename.replace(/^.*(\.[^.]+)$/, "$1").toLowerCase();
    const type = { ".wav": "audio/wav", ".aif": "audio/aiff", ".aiff": "audio/aiff", ".flac": "audio/flac" }[ext] ?? "application/octet-stream";
    return streamObject(c.env, v.original_key, rangeHeader, type, disposition, headOnly);
  }
  return streamObject(c.env, v.flac_key, rangeHeader, "audio/flac", disposition, headOnly);
});

/** The formats a link offers: its download_format 'original' means WAV. */
const offered = (share: ShareRow): ("wav" | "flac")[] => share.download_format === "both" ? ["wav", "flac"] : share.download_format === "flac" ? ["flac"] : ["wav"];
/**
 * The format to send: "wav" (rebuilt from the FLAC), "flac", or "original" when a WAV
 * can't be rebuilt (12/20-bit) and the bounce is still stored. `?format=original` is
 * the old spelling of wav. Null if the link doesn't offer it.
 */
function downloadFormat(asked: string | undefined, share: ShareRow, v?: VersionRow): "wav" | "flac" | "original" | null {
  const want = asked === "original" ? "wav" : asked ?? offered(share)[0]!;
  if (want !== "wav" && want !== "flac") return null;
  if (!offered(share).includes(want)) return null;
  if (want === "wav" && v && !wavSupported(v)) return v.original_key !== v.flac_key ? "original" : "flac";
  return want;
}
function downloadName(v: VersionRow, format: "wav" | "flac" | "original"): string {
  if (format === "original") return v.original_filename;
  return v.original_filename.replace(/\.[^.]+$/, "") + (format === "wav" ? ".wav" : ".flac");
}

// Every track in the link, newest version of each, as one zip. Entries are
// stored, not compressed, so each file is byte-identical to its single
// download; sizes are known up front, so the response has a Content-Length.
// R2 objects are opened one at a time as the zip reaches them.
publicShare.get("/:token/download-all", async (c) => {
  const r = await resolveShare(c.env, c.req.param("token"), unlockOf(c));
  if (!r.ok) return c.json({ error: r.error }, r.status);
  if (!r.share.allow_download) return c.json({ error: "downloads are not enabled for this link" }, 403);
  const asked = downloadFormat(c.req.query("format"), r.share);
  if (!asked) return c.json({ error: `this link offers ${offered(r.share).join(" and ")} only` }, 403);
  const m = await manifest(c.env, r.share);
  if (!m) return c.json({ error: "not found" }, 404);
  const trackIds = m.tracks.map((t) => t.id);
  if (!trackIds.length) return c.json({ error: "nothing to download yet" }, 404);
  const rows = (await c.env.DB.prepare(`SELECT * FROM versions WHERE track_id IN (${trackIds.map(() => "?").join(",")}) ORDER BY version_number`).bind(...trackIds).all<VersionRow>()).results;
  const newest = new Map<string, VersionRow>();
  for (const v of rows) newest.set(v.track_id, v); // ordered by version_number, so the last one wins
  if (!newest.size) return c.json({ error: "nothing to download yet" }, 404);
  const pad = Math.max(2, String(m.tracks.length).length);
  const used = new Set<string>();
  const entries = m.tracks.flatMap((t) => {
    const v = newest.get(t.id);
    if (!v) return [];
    const format = downloadFormat(asked, r.share, v)!;
    const base = downloadName(v, format).replace(/[\/\\]/g, "_");
    // Number the files in album order, unless the bounce is already numbered ("03 - Title.wav").
    const num = String(t.position).padStart(pad, "0");
    const prefix = /^\d{1,3}(\s|[-_.])/.test(base) ? "" : `${num} `;
    let name = `${prefix}${base}`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${prefix}${base.replace(/(\.[^.]+)?$/, ` (${n})$1`)}`;
    used.add(name.toLowerCase());
    const size = format === "wav" ? wavSize(v) : format === "flac" ? v.flac_bytes : v.original_bytes;
    return [{ v, format, key: format === "original" ? v.original_key : v.flac_key, name, size, lastModified: new Date(v.created_at) }];
  });
  const env = c.env;
  const waitUntil = (p: Promise<unknown>) => c.executionCtx.waitUntil(p);
  async function* files() {
    for (const e of entries) {
      if (e.format === "wav") { yield { input: wavStream(env, e.v, waitUntil), name: e.name, size: e.size, lastModified: e.lastModified }; continue; }
      const obj = await env.AUDIO.get(e.key);
      if (!obj) throw new Error(`object missing for version ${e.v.id}`);
      yield { input: obj.body, name: e.name, size: e.size, lastModified: e.lastModified };
    }
  }
  const req = c.req.raw;
  if (c.req.method !== "HEAD") c.executionCtx.waitUntil(Promise.all(entries.map((e) => logEvent(env, r.share, "download", e.v.id, req, "zip"))));
  const title = [m.album?.artist, m.album?.title ?? "Playerr"].filter(Boolean).join(" - ") + (r.share.scope === "track" ? ` - ${m.tracks[0]?.title ?? "track"}` : "");
  const filename = `${title}.zip`.replace(/[\/\\]/g, "_");
  const safe = filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  const headers = {
    "content-type": "application/zip", "cache-control": "private, no-store",
    "content-disposition": `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
  };
  const length = predictLength(entries.map((e) => ({ name: e.name, size: e.size })));
  if (c.req.method === "HEAD") return new Response(null, { headers: { ...headers, "content-length": String(length) } });
  // A fixed-length stream makes the Worker send Content-Length, so browsers show real progress.
  const sized = new FixedLengthStream(Number(length));
  c.executionCtx.waitUntil(makeZip(files()).pipeTo(sized.writable).catch(() => {}));
  return new Response(sized.readable, { headers });
});

// ---- comments through a share ----

/** The album a link belongs to (its own, or its track's). */
async function shareAlbum(env: Env, share: ShareRow): Promise<AlbumRow | null> {
  const albumId = share.scope === "album" ? share.scope_id
    : (await env.DB.prepare("SELECT album_id FROM tracks WHERE id = ?").bind(share.scope_id).first<{ album_id: string }>())?.album_id;
  return albumId ? env.DB.prepare("SELECT * FROM albums WHERE id = ?").bind(albumId).first<AlbumRow>() : null;
}

// The deliverables button goes through here so the open is logged (and access is
// re-checked) before the browser is sent on to the external link.
publicShare.get("/:token/deliverables", async (c) => {
  const r = await resolveShare(c.env, c.req.param("token"), unlockOf(c));
  if (!r.ok) return c.json({ error: r.error }, r.status);
  const trackId = c.req.query("track"), linkId = c.req.query("link");
  let url: string | null = null, versionId: string | null = null;
  if (linkId) {
    // A collaborator's link: shown under the same rules as the manifest's.
    const l = await c.env.DB.prepare("SELECT * FROM deliverable_links WHERE id = ?").bind(linkId).first<LinkRow>();
    const album = l ? await shareAlbum(c.env, r.share) : null;
    if (l && album && l.album_id === album.id && r.share.allow_download) {
      if (!l.track_id) url = album.approved_at ? l.url : null;
      else {
        const found = await trackInScope(c.env, r.share, l.track_id);
        url = found && found.track.approved_at && !album.single ? l.url : null;
        versionId = found?.track.approved_version_id ?? null;
      }
    }
    if (url) { c.executionCtx.waitUntil(logEvent(c.env, r.share, "deliverables", versionId, c.req.raw, `link:${l!.id}`)); return new Response(null, { status: 302, headers: { location: url, "cache-control": "private, no-store", "referrer-policy": "no-referrer" } }); }
    return c.json({ error: "the deliverables aren't available on this link" }, 404);
  } else if (trackId) {
    // A track's own deliverables; the event carries the approved version, which names the track.
    const found = await trackInScope(c.env, r.share, trackId);
    url = found ? trackDeliverablesState(r.share, found.album, found.track).deliverables_url : null;
    versionId = found?.track.approved_version_id ?? null;
  } else {
    const album = await shareAlbum(c.env, r.share);
    url = album ? deliverablesState(r.share, album).deliverables_url : null;
  }
  if (!url) return c.json({ error: "the deliverables aren't available on this link" }, 404);
  c.executionCtx.waitUntil(logEvent(c.env, r.share, "deliverables", versionId, c.req.raw));
  return new Response(null, { status: 302, headers: { location: url, "cache-control": "private, no-store", "referrer-policy": "no-referrer" } });
});

/** A collaborator on this album is signed in on this browser: an approval through the client's
 *  link would pass as the client's, so they approve on the artist's behalf through /m instead. */
const ON_BEHALF = "you're signed in as a collaborator: approve on behalf of the artist instead";
async function collaboratorHere(c: { env: Env; req: { header(n: string): string | undefined } }, albumId: string): Promise<boolean> {
  const s = await checkMemberSession(c.env.DB, c.env.PUBLIC_BASE_URL, c.req.header("cookie"));
  return !!s && !!(await c.env.DB.prepare("SELECT 1 FROM collaborators WHERE album_id = ? AND email = ?").bind(albumId, s.email).first());
}

// The client approves the album, which unlocks its deliverables link. Once approved it stays
// approved (a repeat is a no-op); only the admin can reset it.
publicShare.post("/:token/approve", async (c) => {
  const r = await resolveShare(c.env, c.req.param("token"), unlockOf(c));
  if (!r.ok) return c.json({ error: r.error }, r.status);
  if (r.share.collaborator_id) return c.json({ error: "a collaborator's link can't approve" }, 403);
  const album = await shareAlbum(c.env, r.share);
  if (!album) return c.json({ error: "not found" }, 404);
  if (await collaboratorHere(c, album.id)) return c.json({ error: ON_BEHALF }, 403);
  if (r.share.scope !== "album" && !album.single) return c.json({ error: "approve from a link to the whole album" }, 403);
  if (!r.share.allow_download) return c.json({ error: "there's nothing to approve on this link" }, 403);
  const body = await c.req.json<{ name?: string }>().catch(() => ({} as { name?: string }));
  const name = (body.name ?? "").trim();
  if (!name) return c.json({ error: "name is required" }, 400);
  if (name.length > MAX_AUTHOR) return c.json({ error: `name is limited to ${MAX_AUTHOR} characters` }, 400);
  if (await approveAlbum(c.env, album.id, now(), name, r.share.id))
    c.executionCtx.waitUntil(Promise.all([notifyApproval(c.env, album.id), notifyDeliverables(c.env, album.id)]));
  const fresh = await c.env.DB.prepare("SELECT * FROM albums WHERE id = ?").bind(album.id).first<AlbumRow>();
  return c.json(deliverablesState(r.share, fresh!));
});

// "Email me when the deliverables are ready": any link that allows downloads, while the
// album has no deliverables link, or with `track_id`, for an approved track (not on a single)
// with no link of its own while the album's deliverables aren't open. One waiting request per
// address, album and track (notify.ts sends it once the link is set and unlocked; a track's
// request is also answered by the album's link). At most 20 addresses waiting per album.
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
publicShare.post("/:token/deliverables-notify", async (c) => {
  const r = await resolveShare(c.env, c.req.param("token"), unlockOf(c));
  if (!r.ok) return c.json({ error: r.error }, r.status);
  if (!r.share.allow_download) return c.json({ error: "this link has no downloads" }, 403);
  const body = await c.req.json<{ email?: string; track_id?: string }>().catch(() => ({} as { email?: string; track_id?: string }));
  let album: AlbumRow | null, trackId: string | null = null;
  if (body.track_id) {
    const found = await trackInScope(c.env, r.share, body.track_id);
    if (!found) return c.json({ error: "not found" }, 404);
    if (!trackDeliverablesState(r.share, found.album, found.track).deliverables_pending)
      return c.json({ error: found.track.deliverables_url || (found.album.approved_at && found.album.deliverables_url) ? "the deliverables are already here" : found.album.approved_at ? "the album is approved: ask for the album's deliverables instead" : "approve the track first" }, 409);
    album = found.album; trackId = found.track.id;
  } else {
    album = await shareAlbum(c.env, r.share);
    if (!album) return c.json({ error: "not found" }, 404);
    if (album.deliverables_url) return c.json({ error: "the deliverables are already here" }, 409);
  }
  const email = (body.email ?? "").trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) return c.json({ error: "enter a valid email address" }, 400);
  const waiting = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM deliverables_requests WHERE album_id = ? AND notified_at IS NULL").bind(album.id).first<{ n: number }>();
  if ((waiting?.n ?? 0) >= 20) return c.json({ error: "too many addresses are already waiting for this album" }, 429);
  // One row per address, album and track: asking again replaces it (and waits again).
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM deliverables_requests WHERE album_id = ? AND track_id IS ? AND email = ?").bind(album.id, trackId, email),
    c.env.DB.prepare("INSERT INTO deliverables_requests (album_id, track_id, share_id, email, created_at) VALUES (?,?,?,?,?)").bind(album.id, trackId, r.share.id, email, now()),
  ]);
  return c.json({ ok: true, email });
});

/** Approve an album (once) and every track not yet approved, at its newest version. True if it changed. */
export async function approveAlbum(env: Env, albumId: string, at: string, by: string, shareId: string | null): Promise<boolean> {
  const done = await env.DB.prepare("UPDATE albums SET approved_at = ?, approved_by = ?, approved_share_id = ? WHERE id = ? AND approved_at IS NULL")
    .bind(at, by, shareId, albumId).run();
  if (!done.meta.changes) return false;
  await approveRemainingTracks(env, albumId, at, by, shareId);
  return true;
}

export async function approveRemainingTracks(env: Env, albumId: string, at: string, by: string, shareId: string | null) {
  await env.DB.prepare(
    `UPDATE tracks SET approved_at = ?, approved_by = ?, approved_share_id = ?,
       approved_version_id = (SELECT v.id FROM versions v WHERE v.track_id = tracks.id ORDER BY v.version_number DESC LIMIT 1)
     WHERE album_id = ? AND approved_at IS NULL AND EXISTS (SELECT 1 FROM versions v WHERE v.track_id = tracks.id)`,
  ).bind(at, by, shareId, albumId).run();
}

/** A track (by id) the share can see, with its album. */
async function trackInScope(env: Env, share: ShareRow, trackId: string) {
  const track = await env.DB.prepare("SELECT * FROM tracks WHERE id = ?").bind(trackId).first<TrackRow>();
  if (!track) return null;
  if (share.scope === "track" ? track.id !== share.scope_id : track.album_id !== share.scope_id) return null;
  const album = await env.DB.prepare("SELECT * FROM albums WHERE id = ?").bind(track.album_id).first<AlbumRow>();
  return album ? { track, album } : null;
}

const trackApproval = (t: TrackRow) => (t.approved_at ? { version_id: t.approved_version_id ?? null, approved_at: t.approved_at, approved_by: t.approved_by ?? null } : null);

// The client approves one track at the version they're hearing. It tells the engineer, and
// unlocks the track's own deliverables link if it has one; the album's stay locked until
// the whole album is approved.
// Until then the client can approve a newer version instead, or take the approval back.
publicShare.post("/:token/tracks/:trackId/approve", async (c) => {
  const r = await resolveShare(c.env, c.req.param("token"), unlockOf(c));
  if (!r.ok) return c.json({ error: r.error }, r.status);
  const found = await trackInScope(c.env, r.share, c.req.param("trackId"));
  if (!found) return c.json({ error: "not found" }, 404);
  if (found.album.approved_at) return c.json({ error: "the album is already approved" }, 409);
  if (r.share.collaborator_id) return c.json({ error: "a collaborator's link can't approve" }, 403);
  if (await collaboratorHere(c, found.album.id)) return c.json({ error: ON_BEHALF }, 403);
  const body = await c.req.json<{ name?: string; version_id?: string }>().catch(() => ({} as { name?: string; version_id?: string }));
  const name = (body.name ?? "").trim();
  if (!name) return c.json({ error: "name is required" }, 400);
  if (name.length > MAX_AUTHOR) return c.json({ error: `name is limited to ${MAX_AUTHOR} characters` }, 400);
  const v = await c.env.DB.prepare("SELECT id FROM versions WHERE id = ? AND track_id = ?").bind(body.version_id ?? "", found.track.id).first<{ id: string }>();
  if (!v) return c.json({ error: "version_id must be a version of this track" }, 400);
  const at = now();
  await c.env.DB.prepare("UPDATE tracks SET approved_at = ?, approved_by = ?, approved_version_id = ?, approved_share_id = ? WHERE id = ?")
    .bind(at, name, v.id, r.share.id, found.track.id).run();
  // A single: approving its track is approving the release.
  if (found.album.single && await approveAlbum(c.env, found.album.id, at, name, r.share.id))
    c.executionCtx.waitUntil(Promise.all([notifyApproval(c.env, found.album.id), notifyDeliverables(c.env, found.album.id)]));
  // A track with its own deliverables link (a single from the album): anyone who asked for it can
  // now be emailed, and the collaborators hear of the approval (not again for a change of version).
  else if (found.track.deliverables_url || await c.env.DB.prepare("SELECT 1 FROM deliverable_links WHERE track_id = ? LIMIT 1").bind(found.track.id).first())
    c.executionCtx.waitUntil(Promise.all([
      found.track.deliverables_url ? notifyDeliverables(c.env, found.album.id) : null, found.track.approved_at ? null : notifyTrackApproval(c.env, found.track.id)]));
  const fresh = await c.env.DB.prepare("SELECT * FROM tracks WHERE id = ?").bind(found.track.id).first<TrackRow>();
  return c.json({ approval: trackApproval(fresh!) });
});

publicShare.delete("/:token/tracks/:trackId/approve", async (c) => {
  const r = await resolveShare(c.env, c.req.param("token"), unlockOf(c));
  if (!r.ok) return c.json({ error: r.error }, r.status);
  const found = await trackInScope(c.env, r.share, c.req.param("trackId"));
  if (!found) return c.json({ error: "not found" }, 404);
  if (found.album.approved_at) return c.json({ error: "the album is already approved; ask your engineer to change it" }, 409);
  if (r.share.collaborator_id) return c.json({ error: "a collaborator's link can't approve" }, 403);
  if (await collaboratorHere(c, found.album.id)) return c.json({ error: ON_BEHALF }, 403);
  await c.env.DB.prepare("UPDATE tracks SET approved_at = NULL, approved_by = NULL, approved_version_id = NULL, approved_share_id = NULL WHERE id = ?")
    .bind(found.track.id).run();
  return c.json({ approval: null });
});

publicShare.get("/:token/comments/:versionId", async (c) => {
  const r = await resolveShare(c.env, c.req.param("token"), unlockOf(c));
  if (!r.ok) return c.json({ error: r.error }, r.status);
  const v = await versionInScope(c.env, r.share, c.req.param("versionId"));
  if (!v) return c.json({ error: "not found" }, 404);
  return c.json(await listComments(c.env.DB, v.id));
});

publicShare.post("/:token/comments/:versionId", async (c) => {
  const r = await resolveShare(c.env, c.req.param("token"), unlockOf(c));
  if (!r.ok) return c.json({ error: r.error }, r.status);
  const v = await versionInScope(c.env, r.share, c.req.param("versionId"));
  if (!v) return c.json({ error: "not found" }, 404);
  const input = await c.req.json<CommentInput>().catch(() => ({} as CommentInput));
  const valid = await validateComment(c.env.DB, v, input);
  if (!valid.ok) return c.json({ error: valid.error }, 400);
  return c.json(await insertComment(c.env.DB, v, valid, r.share.id), 201);
});

publicShare.post("/:token/comments/:versionId/:commentId/resolve", async (c) => {
  const r = await resolveShare(c.env, c.req.param("token"), unlockOf(c));
  if (!r.ok) return c.json({ error: r.error }, r.status);
  const v = await versionInScope(c.env, r.share, c.req.param("versionId"));
  if (!v) return c.json({ error: "not found" }, 404);
  const owned = await c.env.DB.prepare("SELECT id FROM comments WHERE id = ? AND version_id = ?").bind(c.req.param("commentId"), v.id).first();
  if (!owned) return c.json({ error: "not found" }, 404);
  const body = await c.req.json<{ resolved?: boolean }>().catch(() => ({} as { resolved?: boolean }));
  const ok = await setResolved(c.env.DB, c.req.param("commentId"), body.resolved !== false);
  return ok ? c.json({ ok: true }) : c.json({ error: "only top-level comments can be resolved" }, 400);
});
