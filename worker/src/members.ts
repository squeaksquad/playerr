// /m: what a signed-in collaborator can do (migration 0025). They sign in with
// a one-time code to the address an admin added them with (src/passkeys.ts),
// which sets the playerr_member cookie (src/auth.ts). That session reaches
// only these routes: the albums they're on, the token of the share behind
// their player, approving on the artist's behalf, and their own deliverables
// links. Every request re-reads the collaborators row, so removing someone
// takes effect at once.

import { Hono } from "hono";
import { cors } from "hono/cors";
import { checkMemberSession } from "./auth.ts";
import { collaboratorShareId, collaboratorToken, LABEL_MAX, MAX_LINKS, onBehalf, validLinkUrl, type CollaboratorRow, type LinkRow } from "./collaborators.ts";
import { type AlbumRow, type TrackRow } from "./db.ts";
import { approveAlbum } from "./shares.ts";
import { now } from "./db.ts";
import { notifyApproval, notifyDeliverables, notifyLinkChange, notifyLinkLive, notifyTrackApproval } from "./notify.ts";

export const members = new Hono<{ Bindings: Env; Variables: { member: string } }>();

// Dev only, as for /api: the app runs on another localhost port.
members.use("*", cors({
  origin: (o) => (/^https?:\/\/localhost(:\d+)?$/.test(o ?? "") ? o : ""),
  allowHeaders: ["content-type"], allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"], credentials: true,
}));
members.use("*", async (c, next) => {
  if (c.req.method === "OPTIONS") return next();
  const s = await checkMemberSession(c.env.DB, c.env.PUBLIC_BASE_URL, c.req.header("cookie"));
  if (!s) return c.json({ error: "sign in" }, 401);
  c.set("member", s.email);
  await next();
  if (s.refresh) c.res.headers.append("set-cookie", s.refresh);
});

/** The signed-in collaborator's row on an album, or null. */
const onAlbum = (c: { env: Env; get(k: "member"): string }, albumId: string) =>
  c.env.DB.prepare("SELECT * FROM collaborators WHERE album_id = ? AND email = ?").bind(albumId, c.get("member")).first<CollaboratorRow>();

members.get("/me", async (c) => {
  const albums = (await c.env.DB.prepare(
    `SELECT a.id, a.title, a.artist, a.approved_at, c.can_add_links, c.name FROM collaborators c JOIN albums a ON a.id = c.album_id
      WHERE c.email = ? ORDER BY a.updated_at DESC`,
  ).bind(c.get("member")).all<{ id: string; title: string; artist: string | null; approved_at: string | null; can_add_links: number; name: string | null }>()).results;
  return c.json({ email: c.get("member"), albums: albums.map((a) => ({ ...a, can_add_links: !!a.can_add_links })) });
});

/** The token of the share behind this collaborator's player for the album. */
members.post("/albums/:id/open", async (c) => {
  const row = await onAlbum(c, c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  return c.json({ token: await collaboratorToken(c.env, row) });
});

// ---- approving on the artist's behalf ----
// A collaborator may mark the album or a track approved for the artist, after a
// confirmation in the page (the request must say on_behalf: true). It's credited
// "<name>, for the artist" and otherwise works like the client's approval:
// the same emails, the same unlocks, the same rules for taking a track back.

members.post("/albums/:id/approve", async (c) => {
  const who = await onAlbum(c, c.req.param("id"));
  if (!who) return c.json({ error: "not found" }, 404);
  const b = await c.req.json<{ on_behalf?: boolean }>().catch(() => ({} as { on_behalf?: boolean }));
  if (b.on_behalf !== true) return c.json({ error: "confirm you're approving on behalf of the artist" }, 400);
  if (await approveAlbum(c.env, who.album_id, now(), onBehalf(who), await collaboratorShareId(c.env, who)))
    c.executionCtx.waitUntil(Promise.all([notifyApproval(c.env, who.album_id), notifyDeliverables(c.env, who.album_id)]));
  const a = await c.env.DB.prepare("SELECT approved_at, approved_by FROM albums WHERE id = ?").bind(who.album_id).first<{ approved_at: string; approved_by: string }>();
  return c.json({ approval: a });
});

async function trackFor(c: { env: Env; get(k: "member"): string }, trackId: string) {
  const track = await c.env.DB.prepare("SELECT * FROM tracks WHERE id = ?").bind(trackId).first<TrackRow>();
  const who = track ? await onAlbum(c, track.album_id) : null;
  const album = who ? await c.env.DB.prepare("SELECT * FROM albums WHERE id = ?").bind(track!.album_id).first<AlbumRow>() : null;
  return track && who && album ? { track, who, album } : null;
}
const trackApproval = async (env: Env, id: string) => {
  const t = (await env.DB.prepare("SELECT * FROM tracks WHERE id = ?").bind(id).first<TrackRow>())!;
  return t.approved_at ? { version_id: t.approved_version_id ?? null, approved_at: t.approved_at, approved_by: t.approved_by ?? null } : null;
};

members.post("/tracks/:id/approve", async (c) => {
  const f = await trackFor(c, c.req.param("id"));
  if (!f) return c.json({ error: "not found" }, 404);
  if (f.album.approved_at) return c.json({ error: "the album is already approved" }, 409);
  const b = await c.req.json<{ on_behalf?: boolean; version_id?: string }>().catch(() => ({} as { on_behalf?: boolean; version_id?: string }));
  if (b.on_behalf !== true) return c.json({ error: "confirm you're approving on behalf of the artist" }, 400);
  const v = await c.env.DB.prepare("SELECT id FROM versions WHERE id = ? AND track_id = ?").bind(b.version_id ?? "", f.track.id).first<{ id: string }>();
  if (!v) return c.json({ error: "version_id must be a version of this track" }, 400);
  const at = now(), by = onBehalf(f.who), shareId = await collaboratorShareId(c.env, f.who);
  await c.env.DB.prepare("UPDATE tracks SET approved_at = ?, approved_by = ?, approved_version_id = ?, approved_share_id = ? WHERE id = ?")
    .bind(at, by, v.id, shareId, f.track.id).run();
  // As for the client: a single's track is the release; a track with its own deliverables tells who's waiting and the collaborators.
  if (f.album.single && await approveAlbum(c.env, f.album.id, at, by, shareId))
    c.executionCtx.waitUntil(Promise.all([notifyApproval(c.env, f.album.id), notifyDeliverables(c.env, f.album.id)]));
  else if (f.track.deliverables_url || await c.env.DB.prepare("SELECT 1 FROM deliverable_links WHERE track_id = ? LIMIT 1").bind(f.track.id).first())
    c.executionCtx.waitUntil(Promise.all([
      f.track.deliverables_url ? notifyDeliverables(c.env, f.album.id) : null, f.track.approved_at ? null : notifyTrackApproval(c.env, f.track.id)]));
  return c.json({ approval: await trackApproval(c.env, f.track.id) });
});

members.delete("/tracks/:id/approve", async (c) => {
  const f = await trackFor(c, c.req.param("id"));
  if (!f) return c.json({ error: "not found" }, 404);
  if (f.album.approved_at) return c.json({ error: "the album is already approved; ask the engineer to change it" }, 409);
  await c.env.DB.prepare("UPDATE tracks SET approved_at = NULL, approved_by = NULL, approved_version_id = NULL, approved_share_id = NULL WHERE id = ?").bind(f.track.id).run();
  return c.json({ approval: null });
});

// ---- their own deliverables links ----

type LinkBody = { label?: string; url?: string; track_id?: string | null };
function checkLink(b: LinkBody, partial: boolean): string | null {
  if (!partial || b.label !== undefined) {
    const l = b.label?.trim() ?? "";
    if (!l) return "give the link a name, like “Multitracks”";
    if (l.length > LABEL_MAX) return `the name is at most ${LABEL_MAX} characters`;
  }
  if ((!partial || b.url !== undefined) && !validLinkUrl(b.url?.trim() ?? "")) return "the link must be an https:// URL";
  return null;
}
const trackTitle = async (env: Env, id: string | null) =>
  (id ? (await env.DB.prepare("SELECT title FROM tracks WHERE id = ?").bind(id).first<{ title: string }>())?.title ?? null : null);
const myLinks = async (env: Env, collaboratorId: string) =>
  (await env.DB.prepare("SELECT id, track_id, label, url FROM deliverable_links WHERE collaborator_id = ? ORDER BY created_at").bind(collaboratorId).all()).results;
/** Their link, if they may still edit it. */
async function ownLink(c: { env: Env; get(k: "member"): string }, id: string) {
  const l = await c.env.DB.prepare("SELECT * FROM deliverable_links WHERE id = ?").bind(id).first<LinkRow>();
  if (!l) return null;
  const who = await c.env.DB.prepare("SELECT * FROM collaborators WHERE id = ? AND email = ? AND can_add_links = 1").bind(l.collaborator_id, c.get("member")).first<CollaboratorRow>();
  return who ? { l, who } : null;
}

// Their links on an album, for the panel on the client's link (whose manifest doesn't carry them).
members.get("/albums/:id/links", async (c) => {
  const who = await onAlbum(c, c.req.param("id"));
  if (!who) return c.json({ error: "not found" }, 404);
  return c.json({ my_links: who.can_add_links ? await myLinks(c.env, who.id) : [] });
});

members.post("/albums/:id/links", async (c) => {
  const who = await onAlbum(c, c.req.param("id"));
  if (!who?.can_add_links) return c.json({ error: who ? "you can't add links to this album" : "not found" }, who ? 403 : 404);
  const b = await c.req.json<LinkBody>().catch(() => ({} as LinkBody));
  const bad = checkLink(b, false);
  if (bad) return c.json({ error: bad }, 400);
  const trackId = b.track_id || null;
  if (trackId && !(await c.env.DB.prepare("SELECT 1 FROM tracks WHERE id = ? AND album_id = ?").bind(trackId, who.album_id).first()))
    return c.json({ error: "that track isn't on this album" }, 400);
  const n = (await c.env.DB.prepare("SELECT COUNT(*) AS n FROM deliverable_links WHERE collaborator_id = ?").bind(who.id).first<{ n: number }>())?.n ?? 0;
  if (n >= MAX_LINKS) return c.json({ error: `at most ${MAX_LINKS} links` }, 400);
  const at = now(), label = b.label!.trim(), url = b.url!.trim(), id = crypto.randomUUID();
  await c.env.DB.prepare("INSERT INTO deliverable_links (id, album_id, track_id, collaborator_id, label, url, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .bind(id, who.album_id, trackId, who.id, label, url, at, at).run();
  // The admins hear of it; if clients can already see it, so do the other collaborators.
  c.executionCtx.waitUntil(Promise.all([
    trackTitle(c.env, trackId).then((t) => notifyLinkChange(c.env, who.album_id, who.name || who.email, "added", label, t, url)),
    notifyLinkLive(c.env, id),
  ]));
  return c.json({ my_links: await myLinks(c.env, who.id) }, 201);
});

members.patch("/links/:id", async (c) => {
  const found = await ownLink(c, c.req.param("id"));
  if (!found) return c.json({ error: "not found" }, 404);
  const { l, who } = found;
  const b = await c.req.json<LinkBody>().catch(() => ({} as LinkBody));
  const bad = checkLink(b, true);
  if (bad) return c.json({ error: bad }, 400);
  const label = b.label?.trim() ?? l.label, url = b.url?.trim() ?? l.url;
  await c.env.DB.prepare("UPDATE deliverable_links SET label = ?, url = ?, updated_at = ? WHERE id = ?").bind(label, url, now(), l.id).run();
  if (label !== l.label || url !== l.url)
    c.executionCtx.waitUntil(trackTitle(c.env, l.track_id).then((t) => notifyLinkChange(c.env, who.album_id, who.name || who.email, "changed", label, t, url)));
  return c.json({ my_links: await myLinks(c.env, who.id) });
});

members.delete("/links/:id", async (c) => {
  const found = await ownLink(c, c.req.param("id"));
  if (!found) return c.json({ error: "not found" }, 404);
  const { l, who } = found;
  await c.env.DB.prepare("DELETE FROM deliverable_links WHERE id = ?").bind(l.id).run();
  c.executionCtx.waitUntil(trackTitle(c.env, l.track_id).then((t) => notifyLinkChange(c.env, who.album_id, who.name || who.email, "removed", l.label, t, null)));
  return c.json({ my_links: await myLinks(c.env, who.id) });
});
