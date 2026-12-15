// Ingest job dispatch, shared by the API (create/retry/finalize), the cron
// (agent uploads that landed or expired) and the container's Durable Object
// (re-dispatch after a restart).
import { now } from "./db.ts";

export interface JobRow {
  id: string; album_id: string; key: string; filename: string; label: string | null; rough?: number;
  status: "awaiting_file" | "queued" | "running" | "done" | "error"; message: string | null; track_id: string | null; version_id: string | null;
  callback_base: string | null; created_at: string; updated_at: string;
  /** Agent uploads (create_upload): when the presigned PUT URL stops working. */
  expires_at?: string | null;
  /** Agent uploads aimed at an existing track: the version goes there instead of to a track matched by title. */
  target_track_id?: string | null;
}

export function jobPayload(env: Env, job: JobRow) {
  return JSON.stringify({ job_id: job.id, key: job.key, filename: job.filename, album_id: job.album_id, label: job.label, target_track_id: job.target_track_id ?? null, api: job.callback_base ?? env.INTERNAL_API_BASE, token: env.INGEST_TOKEN });
}

/** Send a job to the container through its Durable Object. Returns an error message or null. */
export async function dispatchJob(env: Env, job: JobRow): Promise<string | null> {
  try {
    const stub = env.INGEST.get(env.INGEST.idFromName("ingest"));
    const r = await stub.fetch("http://container/ingest", { method: "POST", headers: { "content-type": "application/json" }, body: jobPayload(env, job) });
    if (r.status !== 202) return `ingest container refused the job (${r.status})`;
    return null;
  } catch (err) {
    return `ingest container unavailable: ${(err as Error).message}`;
  }
}

export async function markJob(env: Env, id: string, status: JobRow["status"], message: string | null) {
  // Never over a done job: a dispatch can fail after the container already ran it (see container.ts).
  await env.DB.prepare("UPDATE ingest_jobs SET status = ?, message = ?, updated_at = ? WHERE id = ? AND status != 'done'").bind(status, message, now(), id).run();
}

/** Jobs that were accepted but never finished: re-queue them (container restarts drop its in-memory queue). */
export async function unfinishedJobs(env: Env): Promise<JobRow[]> {
  return (await env.DB.prepare("SELECT * FROM ingest_jobs WHERE status IN ('queued', 'running') ORDER BY created_at").all<JobRow>()).results;
}

// ---- agent uploads (create_upload in src/mcp.ts) ---------------------------

/** The cap on one agent upload. R2 can't refuse a bigger presigned PUT, so a bigger file is deleted when it lands. */
export const AGENT_UPLOAD_MAX_BYTES = 500 * 1024 * 1024;
/** How long a presigned PUT URL works. */
export const AGENT_UPLOAD_TTL_SECONDS = 3600;
/** A PUT that started just before the URL expired may still be arriving; give it this long. */
const EXPIRY_GRACE_MS = 15 * 60 * 1000;

/**
 * Hand an agent upload whose file has landed to the ingest container, like a browser upload
 * after POST /ingest. Safe to call any number of times, from the tool and the cron at once:
 * only the caller that moves the row out of awaiting_file dispatches it. A row whose URL
 * expired with no file is marked error. Returns the row as it now stands.
 */
export async function finalizeUpload(env: Env, id: string, at = Date.now()): Promise<{ job: JobRow; waiting: boolean } | null> {
  const job = await env.DB.prepare("SELECT * FROM ingest_jobs WHERE id = ?").bind(id).first<JobRow>();
  if (!job) return null;
  if (job.status !== "awaiting_file") return { job, waiting: false };
  const head = await env.AUDIO.head(job.key);
  const expired = !!job.expires_at && at > Date.parse(job.expires_at) + EXPIRY_GRACE_MS;
  const fail = async (message: string) => {
    await env.AUDIO.delete(job.key).catch(() => {});
    await env.DB.prepare("UPDATE ingest_jobs SET status = 'error', message = ?, updated_at = ? WHERE id = ? AND status = 'awaiting_file'").bind(message, now(), id).run();
    return { job: { ...job, status: "error" as const, message }, waiting: false };
  };
  if (!head) return expired ? fail("the upload URL expired before the file arrived") : { job, waiting: true };
  if (head.size > AGENT_UPLOAD_MAX_BYTES) return fail(`the file is ${head.size} bytes; the limit is ${AGENT_UPLOAD_MAX_BYTES}`);
  const moved = await env.DB.prepare("UPDATE ingest_jobs SET status = 'queued', message = NULL, updated_at = ? WHERE id = ? AND status = 'awaiting_file'").bind(now(), id).run();
  if (!moved.meta.changes) return { job: (await env.DB.prepare("SELECT * FROM ingest_jobs WHERE id = ?").bind(id).first<JobRow>())!, waiting: false };
  const queued: JobRow = { ...job, status: "queued", message: null };
  const failure = await dispatchJob(env, queued);
  if (failure) { await markJob(env, id, "error", failure); return { job: { ...queued, status: "error", message: failure }, waiting: false }; }
  return { job: queued, waiting: false };
}

/** Cron: start agent uploads whose file landed; expire the ones whose URL ran out with no file. */
export async function sweepAgentUploads(env: Env, at = Date.now()): Promise<void> {
  const { results } = await env.DB.prepare("SELECT id FROM ingest_jobs WHERE status = 'awaiting_file'").all<{ id: string }>();
  for (const { id } of results) {
    await finalizeUpload(env, id, at).catch((err: Error) => console.error(JSON.stringify({ level: "error", message: "agent upload sweep failed", job: id, error: err.message })));
  }
}
