// Email notifications for admins: an hourly or daily digest of client
// comments and single-track approvals, downloads and deliverables-link opens
// (within a few minutes, or daily), and album approvals (right away; also to the album's collaborator
// addresses). Clients who asked get one email when an album's deliverables are ready. A cron trigger runs runNotifications every 5 minutes; approvals are
// sent from the approve route. Mail goes through the EMAIL (send_email)
// binding; without it nothing is sent and the cursors don't move.

import { now } from "./db.ts";
import { decryptToken } from "./shares.ts";

export type CommentsMode = "off" | "hourly" | "daily";
export type DownloadsMode = "off" | "instant" | "daily";
export interface NotificationPrefs {
  email: string; comments: CommentsMode; downloads: DownloadsMode; approvals: number;
  digest_hour: number; timezone: string; comments_checked_at: string; downloads_checked_at: string; updated_at: string;
}

type Mailer = { send(m: { from: { email: string; name: string }; to: string; subject: string; text: string; html: string }): Promise<unknown> };
function mailer(env: Env): { m: Mailer; from: string } | null {
  const m = (env as Env & { EMAIL?: Mailer }).EMAIL;
  const e = env as Env & { EMAIL_FROM?: string; NOTIFY_FROM?: string };
  const from = e.NOTIFY_FROM || e.EMAIL_FROM;
  return m && from ? { m, from } : null;
}
export const emailReady = (env: Env) => mailer(env) !== null;

export function validTimezone(tz: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}
function localHour(at: Date, tz: string): number {
  const h = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hourCycle: "h23" }).format(at);
  return Number(h) % 24;
}
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function clock(samples: number, rate: number): string {
  const s = Math.max(0, Math.floor(samples / Math.max(1, rate)));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
const albumUrl = (env: Env, id: string) => new URL(`/admin/albums/${id}`, env.PUBLIC_BASE_URL).toString();
const settingsUrl = (env: Env) => new URL("/admin?notifications", env.PUBLIC_BASE_URL).toString();

/** `client`: an email to a client (no admin settings footer). */
async function send(env: Env, to: string, subject: string, lines: string[], html: string, client = false): Promise<boolean> {
  const m = mailer(env);
  if (!m) return false;
  const footer = client ? "" : `\n\nChange what Playerr emails you: ${settingsUrl(env)}`;
  const htmlFooter = client ? "" : `<p style="color:#6b7280;font-size:12px;margin-top:24px"><a href="${esc(settingsUrl(env))}" style="color:#6b7280">Change what Playerr emails you</a></p>`;
  try {
    await m.m.send({
      from: { email: m.from, name: "Playerr" }, to, subject,
      text: `${lines.join("\n")}${footer}\n`,
      html: `<div style="font-family:system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.5;color:#1d2125">${html}${htmlFooter}</div>`,
    });
    return true;
  } catch (e) {
    console.error(JSON.stringify({ level: "error", where: "notify/send", subject, message: (e as Error).message }));
    return false;
  }
}

// ---- comments ---------------------------------------------------------------

/** A version's name in players: "Rough" (or "Rough 2"), otherwise "v1", "v2" counted without the roughs. */
interface Numbered { version_number: number | null; rough: number | null; roughs_before: number | null; roughs: number | null }
function vname(v: Numbered): string {
  if (v.version_number === null) return "";
  if (v.rough) return (v.roughs ?? 0) > 1 ? `Rough ${(v.roughs_before ?? 0) + 1}` : "Rough";
  return `v${v.version_number - (v.roughs_before ?? 0)}`;
}

interface CommentLine extends Numbered { album_id: string; album: string; track: string; version_number: number; sample_rate: number; author_name: string; position_samples: number; body: string; parent_id: string | null; created_at: string; label: string | null }

/** Client comments (posted through a share link, not carried over from another version) after `since`. */
async function commentsSince(db: D1Database, since: string, until: string): Promise<CommentLine[]> {
  return (await db.prepare(
    `SELECT a.id AS album_id, a.title AS album, t.title AS track, v.version_number, v.rough, (SELECT COUNT(*) FROM versions r WHERE r.track_id = v.track_id AND r.rough = 1 AND r.version_number < v.version_number) AS roughs_before, (SELECT COUNT(*) FROM versions r WHERE r.track_id = v.track_id AND r.rough = 1) AS roughs, v.sample_rate, c.author_name, c.position_samples, c.body, c.parent_id, c.created_at, s.label
       FROM comments c JOIN versions v ON v.id = c.version_id JOIN tracks t ON t.id = v.track_id JOIN albums a ON a.id = t.album_id
       LEFT JOIN shares s ON s.id = c.share_id
      WHERE c.created_at > ? AND c.created_at <= ? AND c.share_id IS NOT NULL AND c.carried_from IS NULL
      ORDER BY a.title, t.position, c.created_at LIMIT 300`,
  ).bind(since, until).all<CommentLine>()).results;
}

interface TrackApprovalLine extends Numbered { album_id: string; album: string; track: string; version_number: number | null; approved_by: string | null; approved_at: string; label: string | null }

/** Tracks a client approved one by one after `since`, in albums of more than one track (a single's
 *  approval is the album's, which is emailed right away). Approvals that came with approving the
 *  whole album are left to that email. */
async function trackApprovalsSince(db: D1Database, since: string, until: string): Promise<TrackApprovalLine[]> {
  return (await db.prepare(
    `SELECT a.id AS album_id, a.title AS album, t.title AS track, v.version_number, v.rough, (SELECT COUNT(*) FROM versions r WHERE r.track_id = v.track_id AND r.rough = 1 AND r.version_number < v.version_number) AS roughs_before, (SELECT COUNT(*) FROM versions r WHERE r.track_id = v.track_id AND r.rough = 1) AS roughs, t.approved_by, t.approved_at, CASE WHEN s.collaborator_id IS NULL THEN s.label END AS label
       FROM tracks t JOIN albums a ON a.id = t.album_id
       LEFT JOIN versions v ON v.id = t.approved_version_id LEFT JOIN shares s ON s.id = t.approved_share_id
      WHERE t.approved_at > ? AND t.approved_at <= ? AND t.approved_share_id IS NOT NULL
        AND (a.approved_at IS NULL OR t.approved_at <> a.approved_at)
        AND (SELECT COUNT(*) FROM tracks t2 WHERE t2.album_id = a.id) > 1
      ORDER BY a.title, t.position LIMIT 300`,
  ).bind(since, until).all<TrackApprovalLine>()).results;
}

function commentsEmail(env: Env, rows: CommentLine[], approvals: TrackApprovalLine[], period: string) {
  const byAlbum = new Map<string, CommentLine[]>();
  for (const r of rows) byAlbum.set(r.album_id, [...(byAlbum.get(r.album_id) ?? []), r]);
  const approvedBy = new Map<string, TrackApprovalLine[]>();
  for (const r of approvals) approvedBy.set(r.album_id, [...(approvedBy.get(r.album_id) ?? []), r]);
  const albums = new Map<string, string>();
  for (const r of [...rows, ...approvals]) albums.set(r.album_id, r.album);
  const n = rows.length, k = approvals.length;
  const what = [n ? `${n} new ${n === 1 ? "comment" : "comments"}` : "", k ? `${k} ${k === 1 ? "track" : "tracks"} approved` : ""].filter(Boolean).join(", ");
  const subject = albums.size === 1 ? `${what} on “${[...albums.values()][0]}”` : `${what} on ${albums.size} albums`;
  const intro = `${n && k ? "New client comments and track approvals" : n ? "New client comments" : "Tracks approved by clients"} ${period}:`;
  const lines = [intro];
  let html = `<p>${esc(intro)}</p>`;
  for (const [id, title] of albums) {
    const list = byAlbum.get(id) ?? [];
    lines.push("", `${title}  ${albumUrl(env, id)}`);
    html += `<h3 style="margin:18px 0 6px;font-size:15px"><a href="${esc(albumUrl(env, id))}" style="color:#0f766e">${esc(title)}</a></h3><ul style="padding-left:18px;margin:0">`;
    for (const t of approvedBy.get(id) ?? []) {
      const text = `✓ ${t.approved_by ?? "The client"} approved ${t.track}${t.version_number ? ` (${vname(t)})` : ""}${t.label ? ` via “${t.label}”` : ""}`;
      lines.push(`- ${text}`);
      html += `<li style="margin:0 0 8px;color:#0f766e"><strong>${esc(text)}</strong></li>`;
    }
    for (const c of list) {
      const where = `${c.track} (${vname(c)}) at ${clock(c.position_samples, c.sample_rate)}`;
      const who = `${c.author_name}${c.parent_id ? " replied" : ""}`;
      lines.push(`- ${who} on ${where}: ${c.body.replace(/\s+/g, " ").trim()}`);
      html += `<li style="margin:0 0 8px"><strong>${esc(who)}</strong> on ${esc(where)}<br>${esc(c.body).replace(/\n/g, "<br>")}</li>`;
    }
    html += "</ul>";
  }
  if (n >= 300) { lines.push("", "(More than 300; open the albums to see the rest.)"); html += "<p>(More than 300; open the albums to see the rest.)</p>"; }
  return { subject, lines, html };
}

// ---- downloads --------------------------------------------------------------

interface DownloadLine extends Numbered { album_id: string; album: string; track: string; version_number: number; label: string | null; scope: string; at: string; via: string | null; ip_hash: string | null }
interface DeliverablesLine { album_id: string; album: string; label: string | null; at: string; ip_hash: string | null; track: string | null; link: string | null; link_by: string | null }

async function downloadsSince(db: D1Database, since: string, until: string): Promise<DownloadLine[]> {
  return (await db.prepare(
    `SELECT a.id AS album_id, a.title AS album, t.title AS track, v.version_number, v.rough, (SELECT COUNT(*) FROM versions r WHERE r.track_id = v.track_id AND r.rough = 1 AND r.version_number < v.version_number) AS roughs_before, (SELECT COUNT(*) FROM versions r WHERE r.track_id = v.track_id AND r.rough = 1) AS roughs, s.label, s.scope, e.at, e.via, e.ip_hash
       FROM events e JOIN shares s ON s.id = e.share_id JOIN versions v ON v.id = e.version_id JOIN tracks t ON t.id = v.track_id JOIN albums a ON a.id = t.album_id
      WHERE e.kind = 'download' AND e.at > ? AND e.at <= ?
      ORDER BY a.title, e.at LIMIT 500`,
  ).bind(since, until).all<DownloadLine>()).results;
}

/** Opens of an album's deliverables link, or a track's (the event's version names it), through /s/:token/deliverables. */
async function deliverablesSince(db: D1Database, since: string, until: string): Promise<DeliverablesLine[]> {
  return (await db.prepare(
    `SELECT a.id AS album_id, a.title AS album, s.label, e.at, e.ip_hash, t.title AS track, dl.label AS link, COALESCE(co.name, co.email) AS link_by
       FROM events e JOIN shares s ON s.id = e.share_id
       LEFT JOIN versions v ON v.id = e.version_id LEFT JOIN tracks t ON t.id = v.track_id
       LEFT JOIN deliverable_links dl ON e.via = 'link:' || dl.id LEFT JOIN collaborators co ON co.id = dl.collaborator_id
       JOIN albums a ON a.id = CASE WHEN s.scope = 'album' THEN s.scope_id ELSE (SELECT album_id FROM tracks WHERE id = s.scope_id) END
      WHERE e.kind = 'deliverables' AND e.at > ? AND e.at <= ?
      ORDER BY a.title, e.at LIMIT 200`,
  ).bind(since, until).all<DeliverablesLine>()).results;
}

/** "×2" style counts and how many networks (hashed IPs) it came from, when more than one. */
const times = (n: number) => (n > 1 ? ` ×${n}` : "");
const networks = (ips: Set<string | null>) => (ips.size > 1 ? `, from ${ips.size} networks` : "");

function downloadsEmail(env: Env, rows: DownloadLine[], opens: DeliverablesLine[], period: string) {
  const albums = new Map<string, string>();
  for (const r of [...rows, ...opens]) albums.set(r.album_id, r.album);
  const n = rows.length, k = opens.length;
  const what = [n ? `${n} ${n === 1 ? "file" : "files"} downloaded` : "", k ? `${n ? "deliverables" : "Deliverables"} opened${times(k)}` : ""].filter(Boolean).join(", ");
  const subject = `${what} ${n ? "from" : "on"} ${albums.size === 1 ? `“${[...albums.values()][0]}”` : `${albums.size} albums`}`;
  const intro = `${n && k ? "Downloads and deliverables" : n ? "Downloads" : "Deliverables opened"} ${period}:`;
  const lines = [intro];
  let html = `<p>${esc(intro)}</p>`;
  for (const [id, title] of albums) {
    lines.push("", `${title}  ${albumUrl(env, id)}`);
    html += `<h3 style="margin:18px 0 6px;font-size:15px"><a href="${esc(albumUrl(env, id))}" style="color:#0f766e">${esc(title)}</a></h3><ul style="padding-left:18px;margin:0">`;
    // Deliverables opens, one line per link and track (or the album's).
    const byLink = new Map<string, { label: string | null; track: string | null; link: string | null; link_by: string | null; count: number; ips: Set<string | null> }>();
    for (const o of opens.filter((o) => o.album_id === id)) {
      const key = `${o.label ?? ""}|${o.track ?? ""}|${o.link ?? ""}`;
      const g = byLink.get(key) ?? { label: o.label, track: o.track, link: o.link, link_by: o.link_by, count: 0, ips: new Set() };
      g.count++; g.ips.add(o.ip_hash); byLink.set(key, g);
    }
    for (const g of byLink.values()) {
      const what = g.link ? `“${g.link}”${g.link_by ? ` (${g.link_by})` : ""}${g.track ? ` for “${g.track}”` : ""}` : g.track ? `“${g.track}” deliverables` : "the album deliverables";
      const text = `Opened ${what}${times(g.count)} via “${g.label || "Untitled link"}”${networks(g.ips)}`;
      lines.push(`- ${text}`);
      html += `<li style="color:#0f766e"><strong>${esc(text)}</strong></li>`;
    }
    // One line per track and link: single downloads and zips counted apart.
    const grouped = new Map<string, { d: DownloadLine; single: number; zip: number; ips: Set<string | null> }>();
    for (const d of rows.filter((d) => d.album_id === id)) {
      const key = `${d.track}|${d.version_number}|${d.label ?? ""}`;
      const g = grouped.get(key) ?? { d, single: 0, zip: 0, ips: new Set() };
      if (d.via === "zip") g.zip++; else g.single++;
      g.ips.add(d.ip_hash); grouped.set(key, g);
    }
    for (const { d, single, zip, ips } of grouped.values()) {
      const how = [single ? `on its own${times(single)}` : "", zip ? `in a zip${times(zip)}` : ""].filter(Boolean).join(" and ");
      const text = `${d.track} (${vname(d)}) via “${d.label ?? "Untitled link"}”: ${how}${networks(ips)}`;
      lines.push(`- ${text}`);
      html += `<li>${esc(text)}</li>`;
    }
    html += "</ul>";
  }
  return { subject, lines, html };
}

// ---- approvals --------------------------------------------------------------

/** Email every admin who wants approvals, and the album's collaborators. Called (in waitUntil) when a client approves an album. */
export async function notifyApproval(env: Env, albumId: string): Promise<void> {
  const a = await env.DB.prepare(
    "SELECT a.id, a.title, a.artist, a.approved_by, a.approved_at, a.deliverables_url, CASE WHEN s.collaborator_id IS NULL THEN s.label END AS label FROM albums a LEFT JOIN shares s ON s.id = a.approved_share_id WHERE a.id = ?",
  ).bind(albumId).first<{ id: string; title: string; artist: string | null; approved_by: string | null; approved_at: string | null; deliverables_url: string | null; label: string | null }>();
  if (!a?.approved_at) return;
  const waiting = a.deliverables_url ? 0 : ((await env.DB.prepare("SELECT COUNT(*) AS n FROM deliverables_requests WHERE album_id = ? AND notified_at IS NULL").bind(a.id).first<{ n: number }>())?.n ?? 0);
  const next = a.deliverables_url
    ? "The deliverables link is now unlocked on links that allow downloads."
    : `There's no deliverables link yet: add one in the album's Deliverables section${waiting ? ` and ${waiting === 1 ? "the client who asked" : `the ${waiting} people who asked`} will be emailed` : ""}.`;
  const to = (await env.DB.prepare("SELECT email FROM notification_prefs WHERE approvals = 1").all<{ email: string }>()).results;
  const who = a.approved_by ?? "The client";
  const subject = `${who} approved “${a.title}”`;
  const via = a.label ? ` via “${a.label}”` : "";
  const lines = [`${who} approved “${a.title}”${a.artist ? ` by ${a.artist}` : ""}${via}. ${next}`, "", albumUrl(env, a.id)];
  const html = `<p><strong>${esc(who)}</strong> approved <a href="${esc(albumUrl(env, a.id))}" style="color:#0f766e">“${esc(a.title)}”</a>${a.artist ? ` by ${esc(a.artist)}` : ""}${esc(via)}.</p><p>${esc(next)}</p>`;
  const admins = new Set(to.map((r) => r.email.toLowerCase()));
  // Collaborators on the album: the same news without the admin links (they can't sign in).
  const collab = (await collaboratorEmails(env, a.id)).filter((e) => !admins.has(e));
  const name = `“${a.title}”${a.artist ? ` by ${a.artist}` : ""}`;
  const why = "You're getting this because you're listed as a collaborator on this album.";
  const ask = await promptable(env, a.id, null);
  const collabMail = (e: string) => {
    const p = ask.has(e) ? prompt(ask.get(e)!, "the album") : null;
    return send(env, e, subject, [`${who} approved ${name}.`, ...(p ? ["", p.line] : []), "", why],
      `<p><strong>${esc(who)}</strong> approved <strong>${esc(name)}</strong>.</p>${p?.html ?? ""}<p style="color:#6b7280;font-size:12px">${esc(why)}</p>`, true);
  };
  await Promise.all([
    ...to.map((r) => send(env, r.email, subject, lines, html)),
    ...collab.map(collabMail),
  ]);
}

/** A client approved a track that has its own deliverables (a single from the album: the engineer's
 *  link or a collaborator's): tell the
 *  album's collaborators right away, as for an album approval. Admins see it in their digest. */
export async function notifyTrackApproval(env: Env, trackId: string): Promise<void> {
  const t = await env.DB.prepare(
    `SELECT t.title AS track, t.approved_by, t.approved_at, t.album_id, a.title AS album, a.artist, s.label,
            (t.deliverables_url IS NOT NULL OR EXISTS (SELECT 1 FROM deliverable_links l WHERE l.track_id = t.id)) AS own
       FROM tracks t JOIN albums a ON a.id = t.album_id LEFT JOIN shares s ON s.id = t.approved_share_id WHERE t.id = ?`,
  ).bind(trackId).first<{ track: string; approved_by: string | null; approved_at: string | null; album_id: string; album: string; artist: string | null; label: string | null; own: number }>();
  if (!t?.approved_at || !t.own) return;
  const to = await collaboratorEmails(env, t.album_id);
  if (!to.length) return;
  const ask = await promptable(env, t.album_id, trackId);
  const who = t.approved_by ?? "The client";
  const from = `“${t.album}”${t.artist ? ` by ${t.artist}` : ""}`;
  const why = "You're getting this because you're listed as a collaborator on this album.";
  const subject = `${who} approved “${t.track}”`;
  await Promise.all(to.map((e) => {
    const p = ask.has(e) ? prompt(ask.get(e)!, `“${t.track}”`) : null;
    return send(env, e, subject, [`${who} approved “${t.track}” from ${from}.`, ...(p ? ["", p.line] : []), "", why],
      `<p><strong>${esc(who)}</strong> approved <strong>“${esc(t.track)}”</strong> from ${esc(from)}.</p>${p?.html ?? ""}<p style="color:#6b7280;font-size:12px">${esc(why)}</p>`, true);
  }));
}

/** The album's collaborator addresses (migration 0025). */
async function collaboratorEmails(env: Env, albumId: string): Promise<string[]> {
  return (await env.DB.prepare("SELECT email FROM collaborators WHERE album_id = ?").bind(albumId).all<{ email: string }>()).results.map((r) => r.email);
}

/** Collaborators who may add links and haven't for this album (trackId null) or this track:
 *  the approval email asks them to add their deliverables. */
async function promptable(env: Env, albumId: string, trackId: string | null): Promise<Map<string, string>> {
  const rows = (await env.DB.prepare(
    `SELECT c.email FROM collaborators c WHERE c.album_id = ? AND c.can_add_links = 1
       AND NOT EXISTS (SELECT 1 FROM deliverable_links l WHERE l.collaborator_id = c.id AND l.track_id IS ?)`,
  ).bind(albumId, trackId).all<{ email: string }>()).results;
  return new Map(rows.map((r) => [r.email, projectUrl(env, albumId)]));
}
function prompt(url: string, what: string) {
  const line = `Add your deliverables for ${what} (multitracks, stems) here, and they'll show up next to the others: ${url}`;
  return { line, html: `<p>Add your deliverables for ${esc(what)} (multitracks, stems) and they'll show up next to the others.</p><p><a href="${esc(url)}" style="display:inline-block;background:#0f766e;color:#fff;text-decoration:none;padding:9px 16px;border-radius:8px">Add your deliverables</a></p>` };
}

/** A labeled link (a collaborator's, or the engineer's) is up and visible to clients: tell the album's other collaborators
 *  (the artist and management, if they're listed) with the link itself. */
export async function notifyLinkLive(env: Env, linkId: string): Promise<void> {
  const l = await env.DB.prepare(
    `SELECT l.label, l.url, l.track_id, l.collaborator_id, l.album_id, a.title AS album, a.artist, a.approved_at, a.single, t.title AS track, t.approved_at AS track_approved,
            COALESCE(c.name, c.email, 'The engineer') AS who
       FROM deliverable_links l JOIN albums a ON a.id = l.album_id LEFT JOIN collaborators c ON c.id = l.collaborator_id LEFT JOIN tracks t ON t.id = l.track_id
      WHERE l.id = ?`,
  ).bind(linkId).first<{ label: string; url: string; track_id: string | null; collaborator_id: string | null; album_id: string; album: string; artist: string | null; approved_at: string | null; single: number; track: string | null; track_approved: string | null; who: string }>();
  if (!l) return;
  const live = l.track_id ? !!l.track_approved && !l.single : !!l.approved_at;
  if (!live) return;
  const to = (await env.DB.prepare("SELECT email FROM collaborators WHERE album_id = ? AND id IS NOT ?").bind(l.album_id, l.collaborator_id).all<{ email: string }>()).results;
  const what = l.track ? `“${l.track}” (from “${l.album}”${l.artist ? ` by ${l.artist}` : ""})` : `“${l.album}”${l.artist ? ` by ${l.artist}` : ""}`;
  const why = "You're getting this because you're listed as a collaborator on this album.";
  const subject = `${l.label} for “${l.track ?? l.album}” is ready`;
  const lines = [`${l.who} added “${l.label}” for ${what}:`, l.url, "", why];
  const html = `<p><strong>${esc(l.who)}</strong> added “${esc(l.label)}” for <strong>${esc(what)}</strong>.</p><p><a href="${esc(l.url)}" style="display:inline-block;background:#0f766e;color:#fff;text-decoration:none;padding:9px 16px;border-radius:8px">Open “${esc(l.label)}”</a></p><p style="color:#6b7280;font-size:12px">${esc(why)}</p>`;
  await Promise.all(to.map((r) => send(env, r.email, subject, lines, html, true)));
}

const projectUrl = (env: Env, albumId: string) => new URL(`/projects/${albumId}`, env.PUBLIC_BASE_URL).toString();

/** Tell a collaborator they were added (or may now add links), and how to sign in. */
export async function notifyCollaboratorInvite(env: Env, c: { album_id: string; email: string; can_add_links: number }): Promise<boolean> {
  const a = await env.DB.prepare("SELECT title, artist FROM albums WHERE id = ?").bind(c.album_id).first<{ title: string; artist: string | null }>();
  if (!a) return false;
  const name = `“${a.title}”${a.artist ? ` by ${a.artist}` : ""}`;
  const url = projectUrl(env, c.album_id);
  const can = c.can_add_links
    ? "Sign in with this email address to listen, to approve on the artist's behalf when they ask you to, and to add your own deliverables links (multitracks or stems, for the whole album or one track). The client sees them next to the other deliverables once the album, or that track, is approved."
    : "Sign in with this email address to listen, and to approve on the artist's behalf when they ask you to. You'll also get an email when it's approved.";
  const lines = [`You've been added as a collaborator on ${name}.`, "", can, "", url, "", "Signing in sends a one-time code to this address; there's no password."];
  const html = `<p>You've been added as a collaborator on <strong>${esc(name)}</strong>.</p><p>${esc(can)}</p>`
    + `<p><a href="${esc(url)}" style="display:inline-block;background:#0f766e;color:#fff;text-decoration:none;padding:9px 16px;border-radius:8px">Open in Playerr</a></p>`
    + `<p style="color:#6b7280;font-size:12px">Signing in sends a one-time code to this address; there's no password.</p>`;
  return send(env, c.email, `${c.can_add_links ? "Add your deliverables" : "You're on"}: ${a.title}`, lines, html, true);
}

/** A collaborator added, changed or removed one of their links: tell the admins who get approvals. */
export async function notifyLinkChange(env: Env, albumId: string, who: string, what: "added" | "changed" | "removed", label: string, track: string | null, url: string | null): Promise<void> {
  const a = await env.DB.prepare("SELECT id, title FROM albums WHERE id = ?").bind(albumId).first<{ id: string; title: string }>();
  if (!a) return;
  const to = (await env.DB.prepare("SELECT email FROM notification_prefs WHERE approvals = 1").all<{ email: string }>()).results;
  const where = track ? `“${track}”` : "the whole album";
  const subject = `${who} ${what} “${label}” on “${a.title}”`;
  const lines = [`${who} ${what} the deliverables link “${label}” for ${where} on “${a.title}”.${url && what !== "removed" ? `\n${url}` : ""}`, "", albumUrl(env, a.id)];
  const html = `<p><strong>${esc(who)}</strong> ${what} the deliverables link “${esc(label)}” for ${esc(where)} on <a href="${esc(albumUrl(env, a.id))}" style="color:#0f766e">“${esc(a.title)}”</a>.</p>`
    + (url && what !== "removed" ? `<p><a href="${esc(url)}" style="color:#0f766e">${esc(url)}</a></p>` : "");
  await Promise.all(to.map((r) => send(env, r.email, subject, lines, html)));
}

// ---- deliverables ready (to clients who asked) --------------------------------

/** Email each client who asked, once, when what they asked for is unlocked, with the share
 *  link they asked from. An album request waits for the album's link and approval; a track
 *  request for the track's link and approval, or the album's (whichever comes first).
 *  Requests from a link that has since been revoked, expired or lost downloads are closed
 *  without an email. Safe to call any time. */
export async function notifyDeliverables(env: Env, albumId: string): Promise<number> {
  const a = await env.DB.prepare("SELECT id, title, artist, deliverables_url, approved_at FROM albums WHERE id = ?").bind(albumId)
    .first<{ id: string; title: string; artist: string | null; deliverables_url: string | null; approved_at: string | null }>();
  if (!a || !emailReady(env)) return 0;
  const albumOpen = !!a.deliverables_url && !!a.approved_at;
  const pending = (await env.DB.prepare(
    `SELECT r.id, r.email, r.track_id, t.title AS track, t.deliverables_url AS track_url, t.approved_at AS track_approved,
            s.token_enc, s.revoked_at, s.expires_at, s.allow_download
       FROM deliverables_requests r JOIN shares s ON s.id = r.share_id LEFT JOIN tracks t ON t.id = r.track_id
      WHERE r.album_id = ? AND r.notified_at IS NULL LIMIT 50`,
  ).bind(a.id).all<{ id: number; email: string; track_id: string | null; track: string | null; track_url: string | null; track_approved: string | null;
    token_enc: string | null; revoked_at: string | null; expires_at: string | null; allow_download: number }>()).results;
  let sent = 0;
  for (const r of pending) {
    const trackOpen = !!r.track_id && !!r.track_url && !!r.track_approved;
    if (!albumOpen && !trackOpen) continue;
    const live = !r.revoked_at && (!r.expires_at || Date.parse(r.expires_at) > Date.now()) && !!r.allow_download;
    const token = live && r.token_enc ? await decryptToken(env.SHARE_SECRET, r.token_enc) : null;
    let ok = true;
    if (live) {
      const url = token ? new URL(`/s/${token}`, env.PUBLIC_BASE_URL).toString() : null;
      // A track's own link: name the track, and point at its card's button.
      const forTrack = trackOpen && !!r.track;
      const name = forTrack ? `“${r.track}” (from “${a.title}”${a.artist ? ` by ${a.artist}` : ""})` : `“${a.title}”${a.artist ? ` by ${a.artist}` : ""}`;
      const where = forTrack ? `tap “Deliverables” on “${r.track}”` : "tap “Deliverables”";
      const lines = [`The deliverables for ${name} are ready.`, "", url ? `Open the album and ${where}: ${url}` : `Open the album link you were sent and ${where}.`,
        "", "You're getting this because you asked to be emailed when they were ready. This is the only email you'll get about it."];
      const html = `<p>The deliverables for <strong>${esc(name)}</strong> are ready.</p>`
        + (url ? `<p><a href="${esc(url)}" style="display:inline-block;background:#0f766e;color:#fff;text-decoration:none;padding:9px 16px;border-radius:8px">Open the album</a></p><p>Then ${esc(where)}.</p>`
          : `<p>Open the album link you were sent and ${esc(where)}.</p>`)
        + `<p style="color:#6b7280;font-size:12px">You're getting this because you asked to be emailed when they were ready. This is the only email you'll get about it.</p>`;
      ok = await send(env, r.email, `Deliverables ready: ${forTrack ? r.track : a.title}`, lines, html, true);
      if (ok) sent++;
    }
    if (ok) await env.DB.prepare("UPDATE deliverables_requests SET notified_at = ? WHERE id = ?").bind(now(), r.id).run();
  }
  return sent;
}

/** Cron safety net: albums with clients waiting whose deliverables are unlocked (a send that failed, say). */
async function sweepDeliverables(env: Env): Promise<number> {
  const ids = (await env.DB.prepare(
    `SELECT DISTINCT r.album_id FROM deliverables_requests r JOIN albums a ON a.id = r.album_id LEFT JOIN tracks t ON t.id = r.track_id
      WHERE r.notified_at IS NULL AND ((a.deliverables_url IS NOT NULL AND a.approved_at IS NOT NULL)
        OR (t.deliverables_url IS NOT NULL AND t.approved_at IS NOT NULL)) LIMIT 20`,
  ).all<{ album_id: string }>()).results;
  let n = 0;
  for (const { album_id } of ids) n += await notifyDeliverables(env, album_id);
  return n;
}

// ---- the scheduled run ------------------------------------------------------

const HOUR = 3600_000;
/** Daily items go out in the digest hour, at most once per ~day (20 h covers DST shifts). */
const dailyDue = (p: NotificationPrefs, at: Date, checked: string) => localHour(at, p.timezone) === p.digest_hour && at.getTime() - Date.parse(checked) >= 20 * HOUR;

export async function runNotifications(env: Env, at = new Date()): Promise<{ sent: number }> {
  if (!emailReady(env)) return { sent: 0 };
  const until = at.toISOString();
  const prefs = (await env.DB.prepare("SELECT * FROM notification_prefs").all<NotificationPrefs>()).results;
  let sent = await sweepDeliverables(env);
  for (const p of prefs) {
    // Comments
    const commentsDue = p.comments === "hourly" ? at.getTime() - Date.parse(p.comments_checked_at) >= HOUR - 60_000
      : p.comments === "daily" ? dailyDue(p, at, p.comments_checked_at) : false;
    if (commentsDue) {
      const rows = await commentsSince(env.DB, p.comments_checked_at, until);
      const approvals = await trackApprovalsSince(env.DB, p.comments_checked_at, until);
      const any = rows.length + approvals.length > 0;
      const ok = !any || await send(env, p.email, ...spread(commentsEmail(env, rows, approvals, p.comments === "hourly" ? "in the last hour" : "since yesterday")));
      if (ok) { await env.DB.prepare("UPDATE notification_prefs SET comments_checked_at = ? WHERE email = ?").bind(until, p.email).run(); if (any) sent++; }
    } else if (p.comments === "off") {
      await env.DB.prepare("UPDATE notification_prefs SET comments_checked_at = ? WHERE email = ?").bind(until, p.email).run();
    }
    // Downloads
    const downloadsDue = p.downloads === "instant" || (p.downloads === "daily" && dailyDue(p, at, p.downloads_checked_at));
    if (downloadsDue) {
      const rows = await downloadsSince(env.DB, p.downloads_checked_at, until);
      const opens = await deliverablesSince(env.DB, p.downloads_checked_at, until);
      const any = rows.length + opens.length > 0;
      const ok = !any || await send(env, p.email, ...spread(downloadsEmail(env, rows, opens, p.downloads === "daily" ? "since yesterday" : "in the last few minutes")));
      if (ok) { await env.DB.prepare("UPDATE notification_prefs SET downloads_checked_at = ? WHERE email = ?").bind(until, p.email).run(); if (any) sent++; }
    } else if (p.downloads === "off") {
      await env.DB.prepare("UPDATE notification_prefs SET downloads_checked_at = ? WHERE email = ?").bind(until, p.email).run();
    }
  }
  return { sent };
}
const spread = (e: { subject: string; lines: string[]; html: string }) => [e.subject, e.lines, e.html] as const;

/** A sample email so the admin can check delivery. */
export async function sendTest(env: Env, to: string): Promise<boolean> {
  return send(env, to, "Playerr notifications are working",
    ["This is a test from Playerr. Comment digests, downloads and approvals will arrive at this address as you've set them."],
    "<p>This is a test from Playerr. Comment digests, downloads and approvals will arrive at this address as you've set them.</p>");
}

export function defaultPrefs(email: string): NotificationPrefs {
  const t = now();
  return { email, comments: "daily", downloads: "instant", approvals: 1, digest_hour: 9, timezone: "UTC", comments_checked_at: t, downloads_checked_at: t, updated_at: t };
}
