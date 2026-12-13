// The ingest container: ffmpeg + flac + the Python pipeline, reached through
// this Durable Object. One named instance serialises jobs; the container
// sleeps after ten idle minutes so it costs nothing between sessions.
import { Container } from "@cloudflare/containers";
import { jobPayload, unfinishedJobs } from "./ingest.ts";

export class IngestContainer extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = "10m";

  /**
   * The container's job queue lives in memory. After a (re)start, anything
   * still marked queued or running in D1 was lost; hand it back. Re-running a
   * half-finished job is safe: uploads are content-addressed and versions
   * dedupe on the original's hash.
   *
   * This runs before the request that woke the container is forwarded, so the
   * job that request carries arrives twice. server.py ignores a job id it
   * already has, and the Worker won't let a done job be marked anything else.
   */
  override async onStart() {
    const jobs = await unfinishedJobs(this.env);
    for (const job of jobs) {
      try {
        await this.containerFetch("http://container/ingest", { method: "POST", headers: { "content-type": "application/json" }, body: jobPayload(this.env, job) });
      } catch (err) {
        console.error(JSON.stringify({ level: "error", message: "re-dispatch failed", job: job.id, error: (err as Error).message }));
      }
    }
    if (jobs.length) console.log(JSON.stringify({ level: "info", message: "re-dispatched unfinished ingest jobs", count: jobs.length }));
  }
}
