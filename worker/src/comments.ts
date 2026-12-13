// Comments: sample-positioned notes on a version, with one level of replies,
// resolution, and carry-forward between versions of the same track.

import type { VersionRow } from "./db.ts";
import { now } from "./db.ts";

export interface CommentRow {
  id: string; version_id: string; parent_id: string | null; author_name: string; position_samples: number;
  body: string; resolved: number; carried_from: string | null; share_id: string | null; created_at: string;
}

export const MAX_BODY = 4000;
export const MAX_AUTHOR = 80;

export interface CommentInput { author_name?: string; position_samples?: number; body?: string; parent_id?: string | null }

export type Validated = { ok: true; author: string; position: number; body: string; parent: CommentRow | null } | { ok: false; error: string };

/** Validate a new comment against its version; replies inherit the parent's position. */
export async function validateComment(db: D1Database, version: VersionRow, input: CommentInput): Promise<Validated> {
  const author = (input.author_name ?? "").trim();
  const body = (input.body ?? "").trim();
  if (!author) return { ok: false, error: "author_name is required" };
  if (author.length > MAX_AUTHOR) return { ok: false, error: `author_name is limited to ${MAX_AUTHOR} characters` };
  if (!body) return { ok: false, error: "body is required" };
  if (body.length > MAX_BODY) return { ok: false, error: `body is limited to ${MAX_BODY} characters` };
  let parent: CommentRow | null = null;
  if (input.parent_id) {
    parent = await db.prepare("SELECT * FROM comments WHERE id = ?").bind(input.parent_id).first<CommentRow>();
    if (!parent || parent.version_id !== version.id) return { ok: false, error: "parent comment not found on this version" };
    if (parent.parent_id) return { ok: false, error: "replies cannot be nested; reply to the top-level comment" };
  }
  let position = parent ? parent.position_samples : input.position_samples;
  if (position === undefined || position === null || !Number.isInteger(position)) return { ok: false, error: "position_samples must be an integer" };
  if (position < 0 || position > version.duration_samples) return { ok: false, error: `position_samples must be within 0..${version.duration_samples}` };
  return { ok: true, author, position, body, parent };
}

export async function insertComment(db: D1Database, version: VersionRow, v: Extract<Validated, { ok: true }>, shareId: string | null, carriedFrom: string | null = null): Promise<CommentRow> {
  const row: CommentRow = {
    id: crypto.randomUUID(), version_id: version.id, parent_id: v.parent?.id ?? null, author_name: v.author, position_samples: v.position,
    body: v.body, resolved: 0, carried_from: carriedFrom, share_id: shareId, created_at: now(),
  };
  await db.prepare(
    "INSERT INTO comments (id, version_id, parent_id, author_name, position_samples, body, resolved, carried_from, share_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).bind(row.id, row.version_id, row.parent_id, row.author_name, row.position_samples, row.body, row.resolved, row.carried_from, row.share_id, row.created_at).run();
  return row;
}

/** All comments on a version, ordered by position then time. Replies carry their parent's position. */
export async function listComments(db: D1Database, versionId: string): Promise<CommentRow[]> {
  return (await db.prepare("SELECT * FROM comments WHERE version_id = ? ORDER BY position_samples, created_at").bind(versionId).all<CommentRow>()).results;
}

export async function setResolved(db: D1Database, id: string, resolved: boolean): Promise<boolean> {
  const r = await db.prepare("UPDATE comments SET resolved = ? WHERE id = ? AND parent_id IS NULL").bind(resolved ? 1 : 0, id).run();
  return r.meta.changes > 0;
}

/**
 * Copy comments from one version of a track to another, preserving positions
 * (same sample index; versions are assumed aligned). Replies come along with
 * their parent. Idempotent: a comment already carried to the target is skipped.
 */
export async function carryForward(db: D1Database, from: VersionRow, to: VersionRow, unresolvedOnly: boolean): Promise<{ copied: number; skipped: number }> {
  if (from.track_id !== to.track_id) throw new Error("versions belong to different tracks");
  const source = await listComments(db, from.id);
  const already = new Set(
    (await db.prepare("SELECT carried_from FROM comments WHERE version_id = ? AND carried_from IS NOT NULL").bind(to.id).all<{ carried_from: string }>()).results.map((r) => r.carried_from),
  );
  const idMap = new Map<string, string>(); // source id -> new id, for replies
  let copied = 0, skipped = 0;
  const tops = source.filter((c) => !c.parent_id && (!unresolvedOnly || !c.resolved));
  for (const c of tops) {
    if (already.has(c.id)) { skipped++; continue; }
    const position = Math.min(c.position_samples, to.duration_samples);
    const row = await insertComment(db, to, { ok: true, author: c.author_name, position, body: c.body, parent: null }, c.share_id, c.id);
    idMap.set(c.id, row.id);
    copied++;
  }
  for (const c of source.filter((r) => r.parent_id && idMap.has(r.parent_id))) {
    const parentId = idMap.get(c.parent_id!)!;
    const parent = await db.prepare("SELECT * FROM comments WHERE id = ?").bind(parentId).first<CommentRow>();
    await insertComment(db, to, { ok: true, author: c.author_name, position: parent!.position_samples, body: c.body, parent }, c.share_id, c.id);
    copied++;
  }
  return { copied, skipped };
}
