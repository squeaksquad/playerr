// Album collaborators (migration 0025): other people on the project (the mix
// engineer, a producer, the label, the artist's management). Each is emailed
// when the album, or a track with its own deliverables, is approved, and can
// sign in at /projects with their address (a one-time code; src/members.ts)
// to listen. One marked `can_add_links` can also add their own deliverables
// links (multitracks, stems) for the album or one track; clients see those
// beside the engineer's, under the same unlock rules. The player behind
// /projects is an album share link marked with the collaborator's id
// (shares.collaborator_id): never emailed or listed, handed only to the
// signed-in collaborator, and it can't approve.

import { Hono } from "hono";
import type { AdminVars } from "./auth.ts";
import { now } from "./db.ts";
import { decryptToken, EMAIL_RE, encryptToken, newToken, sha256Hex, type ShareRow } from "./shares.ts";
import { notifyCollaboratorInvite, notifyLinkLive } from "./notify.ts";

export interface CollaboratorRow { id: string; album_id: string; email: string; name: string | null; can_add_links: number; created_at: string }
export interface LinkRow { id: string; album_id: string; track_id: string | null; collaborator_id: string | null; label: string; url: string; created_at: string; updated_at: string }

export const MAX_COLLABORATORS = 20;
export const MAX_LINKS = 20;      // per collaborator, and the engineer's per album
export const LABEL_MAX = 60;
export const NAME_MAX = 80;

/** A deliverables link: https only (so it can't become a javascript: link), at most 2048 characters. */
export function validLinkUrl(s: string): boolean {
  if (s.length > 2048) return false;
  try { return new URL(s).protocol === "https:"; } catch { return false; }
}

export async function albumCollaborators(env: Env, albumId: string): Promise<CollaboratorRow[]> {
  return (await env.DB.prepare("SELECT * FROM collaborators WHERE album_id = ? ORDER BY created_at, email").bind(albumId).all<CollaboratorRow>()).results;
}

type LinkBody = { label?: string; url?: string; track_id?: string | null };
/** What's wrong with a link's label or URL, if anything (`partial`: only the fields given). */
export function checkLink(b: LinkBody, partial: boolean): string | null {
  if (!partial || b.label !== undefined) {
    const l = b.label?.trim() ?? "";
    if (!l) return "give the link a name, like “Multitracks”";
    if (l.length > LABEL_MAX) return `the name is at most ${LABEL_MAX} characters`;
  }
  if ((!partial || b.url !== undefined) && !validLinkUrl(b.url?.trim() ?? "")) return "the link must be an https:// URL";
  return null;
}

/** Labeled deliverables links of an album (migrations 0025, 0026), with who added them:
 *  a collaborator (name, else nothing for clients), or the engineer (collaborator_id NULL). */
export async function albumLinks(env: Env, albumId: string) {
  return (await env.DB.prepare(
    `SELECT l.*, c.name AS by_name, c.email AS by_email FROM deliverable_links l LEFT JOIN collaborators c ON c.id = l.collaborator_id
      WHERE l.album_id = ? ORDER BY l.created_at`,
  ).bind(albumId).all<LinkRow & { by_name: string | null; by_email: string | null }>()).results;
}

const liveShare = (env: Env, collaboratorId: string) =>
  env.DB.prepare("SELECT * FROM shares WHERE collaborator_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1").bind(collaboratorId).first<ShareRow>();

const shareLabel = (c: CollaboratorRow) => `${c.name || c.email} (collaborator)`;

/** The token of the share behind the collaborator's player, made if they have none. Only /m hands it out. */
export async function collaboratorToken(env: Env, c: CollaboratorRow): Promise<string> {
  const s = await liveShare(env, c.id);
  const existing = s?.token_enc ? await decryptToken(env.SHARE_SECRET, s.token_enc) : null;
  if (existing) return existing;
  const token = newToken();
  await env.DB.prepare(
    `INSERT INTO shares (id, token_hash, token_enc, scope, scope_id, label, allow_download, download_format, password_hash, expires_at, revoked_at, created_at, preview_title, collaborator_id)
     VALUES (?,?,?,'album',?,?,1,'both',NULL,NULL,NULL,?,NULL,?)`,
  ).bind(crypto.randomUUID(), await sha256Hex(token), await encryptToken(env.SHARE_SECRET, token), c.album_id, shareLabel(c), now(), c.id).run();
  return token;
}

/** The id of the share behind the collaborator's player (made if needed): what their approvals record as approved_share_id. */
export async function collaboratorShareId(env: Env, c: CollaboratorRow): Promise<string> {
  await collaboratorToken(env, c);
  return (await liveShare(env, c.id))!.id;
}

/** How a collaborator's approval is credited: "Jane (mix), for the artist". */
export const onBehalf = (c: CollaboratorRow) => `${c.name || c.email}, for the artist`;

const revokeShares = (env: Env, collaboratorId: string) =>
  env.DB.prepare("UPDATE shares SET revoked_at = ? WHERE collaborator_id = ? AND revoked_at IS NULL").bind(now(), collaboratorId).run();

/** What the admin sees: each collaborator, whether they've signed in, and the links they added. */
export async function adminCollaborators(env: Env, albumId: string) {
  const list = await albumCollaborators(env, albumId);
  const seen = new Set((await env.DB.prepare(
    "SELECT DISTINCT s.collaborator_id FROM shares s JOIN collaborators c ON c.id = s.collaborator_id WHERE c.album_id = ?",
  ).bind(albumId).all<{ collaborator_id: string }>()).results.map((r) => r.collaborator_id));
  return {
    collaborators: list.map((c) => ({ ...c, signed_in: seen.has(c.id) })),
    collaborator_links: (await albumLinks(env, albumId)).map(({ by_email, by_name, ...l }) => ({ ...l, by: by_name || by_email || null })),
  };
}

// ---- admin routes (mounted inside /api, behind requireAdmin) ----

export const collaboratorAdmin = new Hono<{ Bindings: Env; Variables: AdminVars }>();

collaboratorAdmin.post("/albums/:id/collaborators", async (c) => {
  const albumId = c.req.param("id");
  if (!(await c.env.DB.prepare("SELECT 1 FROM albums WHERE id = ?").bind(albumId).first())) return c.json({ error: "not found" }, 404);
  const b = await c.req.json<{ email?: string; name?: string | null; can_add_links?: boolean }>().catch(() => ({} as { email?: string }));
  const emails = [...new Set(String(b.email ?? "").split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (!emails.length) return c.json({ error: "enter an email address" }, 400);
  const bad = emails.find((e) => e.length > 254 || !EMAIL_RE.test(e));
  if (bad) return c.json({ error: `“${bad}” isn't a valid email address` }, 400);
  const name = (b as { name?: string | null }).name?.trim() || null;
  if (name && name.length > NAME_MAX) return c.json({ error: `name is at most ${NAME_MAX} characters` }, 400);
  const count = (await c.env.DB.prepare("SELECT COUNT(*) AS n FROM collaborators WHERE album_id = ?").bind(albumId).first<{ n: number }>())?.n ?? 0;
  if (count + emails.length > MAX_COLLABORATORS) return c.json({ error: `at most ${MAX_COLLABORATORS} collaborators per album` }, 400);
  const canAdd = (b as { can_add_links?: boolean }).can_add_links ? 1 : 0;
  for (const email of emails) {
    const row: CollaboratorRow = { id: crypto.randomUUID(), album_id: albumId, email, name: emails.length === 1 ? name : null, can_add_links: canAdd, created_at: now() };
    const r = await c.env.DB.prepare("INSERT OR IGNORE INTO collaborators (id, album_id, email, name, can_add_links, created_at) VALUES (?,?,?,?,?,?)")
      .bind(row.id, row.album_id, row.email, row.name, row.can_add_links, row.created_at).run();
    if (r.meta.changes) c.executionCtx.waitUntil(notifyCollaboratorInvite(c.env, row));
  }
  return c.json(await adminCollaborators(c.env, albumId), 201);
});

collaboratorAdmin.patch("/collaborators/:id", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM collaborators WHERE id = ?").bind(c.req.param("id")).first<CollaboratorRow>();
  if (!row) return c.json({ error: "not found" }, 404);
  const b = await c.req.json<{ name?: string | null; can_add_links?: boolean }>().catch(() => ({} as { name?: string | null; can_add_links?: boolean }));
  if (b.name !== undefined) {
    const name = b.name?.trim() || null;
    if (name && name.length > NAME_MAX) return c.json({ error: `name is at most ${NAME_MAX} characters` }, 400);
    row.name = name;
    await c.env.DB.prepare("UPDATE collaborators SET name = ? WHERE id = ?").bind(name, row.id).run();
    await c.env.DB.prepare("UPDATE shares SET label = ? WHERE collaborator_id = ?").bind(shareLabel(row), row.id).run();
  }
  if (b.can_add_links !== undefined && !!b.can_add_links !== !!row.can_add_links) {
    row.can_add_links = b.can_add_links ? 1 : 0;
    await c.env.DB.prepare("UPDATE collaborators SET can_add_links = ? WHERE id = ?").bind(row.can_add_links, row.id).run();
    // On: tell them they can add links now. Off: they can still sign in and listen; links they added stay up.
    if (row.can_add_links) c.executionCtx.waitUntil(notifyCollaboratorInvite(c.env, row));
  }
  return c.json(await adminCollaborators(c.env, row.album_id));
});

/** Email the invitation again. */
collaboratorAdmin.post("/collaborators/:id/invite", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM collaborators WHERE id = ?").bind(c.req.param("id")).first<CollaboratorRow>();
  if (!row) return c.json({ error: "not found" }, 404);
  return c.json({ sent: await notifyCollaboratorInvite(c.env, row) });
});

/** Remove a collaborator: they lose the album (their player's link is revoked) and the links they added go. */
collaboratorAdmin.delete("/collaborators/:id", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM collaborators WHERE id = ?").bind(c.req.param("id")).first<CollaboratorRow>();
  if (!row) return c.json({ error: "not found" }, 404);
  await revokeShares(c.env, row.id);
  await c.env.DB.prepare("DELETE FROM collaborators WHERE id = ?").bind(row.id).run();
  return c.json(await adminCollaborators(c.env, row.album_id));
});

/** The engineer's own labeled links (collaborator_id NULL): "Mixing deliverables" beside the
 *  mastering link, for the whole album (track_id null) or one track. Clients see them under the
 *  same rules as the album's and tracks' own links. */
collaboratorAdmin.post("/albums/:id/links", async (c) => {
  const albumId = c.req.param("id");
  if (!(await c.env.DB.prepare("SELECT 1 FROM albums WHERE id = ?").bind(albumId).first())) return c.json({ error: "not found" }, 404);
  const b = await c.req.json<LinkBody>().catch(() => ({} as LinkBody));
  const bad = checkLink(b, false);
  if (bad) return c.json({ error: bad }, 400);
  const trackId = b.track_id || null;
  if (trackId && !(await c.env.DB.prepare("SELECT 1 FROM tracks WHERE id = ? AND album_id = ?").bind(trackId, albumId).first()))
    return c.json({ error: "that track isn't on this album" }, 400);
  const n = (await c.env.DB.prepare("SELECT COUNT(*) AS n FROM deliverable_links WHERE album_id = ? AND collaborator_id IS NULL").bind(albumId).first<{ n: number }>())?.n ?? 0;
  if (n >= MAX_LINKS) return c.json({ error: `at most ${MAX_LINKS} links` }, 400);
  const at = now(), id = crypto.randomUUID();
  await c.env.DB.prepare("INSERT INTO deliverable_links (id, album_id, track_id, collaborator_id, label, url, created_at, updated_at) VALUES (?,?,?,NULL,?,?,?,?)")
    .bind(id, albumId, trackId, b.label!.trim(), b.url!.trim(), at, at).run();
  // If clients can already see it, the collaborators hear of it.
  c.executionCtx.waitUntil(notifyLinkLive(c.env, id));
  return c.json(await adminCollaborators(c.env, albumId), 201);
});

/** Rename or repoint a labeled link (the engineer's or a collaborator's). */
collaboratorAdmin.patch("/collaborator-links/:id", async (c) => {
  const l = await c.env.DB.prepare("SELECT * FROM deliverable_links WHERE id = ?").bind(c.req.param("id")).first<LinkRow>();
  if (!l) return c.json({ error: "not found" }, 404);
  const b = await c.req.json<LinkBody>().catch(() => ({} as LinkBody));
  const bad = checkLink(b, true);
  if (bad) return c.json({ error: bad }, 400);
  await c.env.DB.prepare("UPDATE deliverable_links SET label = ?, url = ?, updated_at = ? WHERE id = ?")
    .bind(b.label?.trim() ?? l.label, b.url?.trim() ?? l.url, now(), l.id).run();
  return c.json(await adminCollaborators(c.env, l.album_id));
});

/** Take down one labeled link (the engineer's or a collaborator's). */
collaboratorAdmin.delete("/collaborator-links/:id", async (c) => {
  const l = await c.env.DB.prepare("SELECT album_id FROM deliverable_links WHERE id = ?").bind(c.req.param("id")).first<{ album_id: string }>();
  if (!l) return c.json({ error: "not found" }, 404);
  await c.env.DB.prepare("DELETE FROM deliverable_links WHERE id = ?").bind(c.req.param("id")).run();
  return c.json(await adminCollaborators(c.env, l.album_id));
});
