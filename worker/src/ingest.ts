// Ingest job dispatch, shared by the API (create/retry) and the container's
// Durable Object (re-dispatch after a restart).
import { now } from "./db.ts";

export interface JobRow {
  id: string; album_id: string; key: string; filename: string; label: string | null; rough?: number;
  status: "queued" | "running" | "done" | "error"; message: string | null; track_id: string | null; version_id: string | null;
  callback_base: string | null; created_at: string; updated_at: string;
}

export function jobPayload(env: Env, job: JobRow) {
  return JSON.stringify({ job_id: job.id, key: job.key, filename: job.filename, album_id: job.album_id, label: job.label, api: job.callback_base ?? env.INTERNAL_API_BASE, token: env.INGEST_TOKEN });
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
