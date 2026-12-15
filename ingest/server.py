#!/usr/bin/env python3
"""
Playerr ingest container: a tiny HTTP server that runs the same pipeline as
playerr_ingest.py on files that were uploaded through the browser.

  GET  /ping                        health
  POST /ingest  {job_id, key, filename, album_id, label, api, token}
        202 immediately; the job runs on a worker thread and reports back to
        the Worker with PATCH {api}/api/ingest/{job_id}. A job id that is
        already queued, running or done here gets 202 {duplicate: true} and
        does not run again.

Jobs run one at a time (ffmpeg and flac are CPU-bound; the container has a
fraction of a vCPU).
"""
from __future__ import annotations

import json
import queue
import shutil
import tempfile
import threading
import traceback
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playerr_ingest import Api, need_tools, prepare, version_payload

jobs: "queue.Queue[dict]" = queue.Queue()

# The Worker can hand over the same job twice: when a dispatch wakes the
# container, IngestContainer.onStart re-sends every unfinished job in D1 (that
# one included) and then the waking request arrives too. A second run would find
# the upload already deleted and report the finished job as failed, so a job id
# this process has queued, is running or has finished is accepted and ignored.
# Failed ids are forgotten: "retry" re-sends them on purpose.
pending: set[str] = set()
finished: set[str] = set()
ids_lock = threading.Lock()


def report(api: Api, job_id: str, **fields) -> None:
    try:
        api.json("PATCH", f"/api/ingest/{job_id}", fields)
    except SystemExit:
        pass  # Api.json calls die() on HTTP errors; never kill the worker thread over a progress update


def download(api: Api, key: str, dest: Path) -> None:
    req = urllib.request.Request(f"{api.base}/api/objects/{urllib.parse.quote(key)}", headers={"authorization": f"Bearer {api.token}", "user-agent": "playerr-ingest/1.0"})
    with urllib.request.urlopen(req) as r, dest.open("wb") as f:
        shutil.copyfileobj(r, f, 1 << 20)


def run_job(job: dict) -> bool:
    """Run one job; True if it finished."""
    api = Api(job["api"], job["token"])
    job_id = job["job_id"]
    report(api, job_id, status="running", message="downloading")
    with tempfile.TemporaryDirectory(prefix="playerr-job-") as tmp:
        work = Path(tmp)
        src = work / job["filename"]
        try:
            download(api, job["key"], src)
            report(api, job_id, status="running", message="analyzing")
            p = prepare(src, work)
            report(api, job_id, status="running", message="uploading")
            # p.src, not src: an MP3 or M4A was decoded, and its WAV is the original.
            ctype = {".wav": "audio/wav", ".wave": "audio/wav", ".aif": "audio/aiff", ".aiff": "audio/aiff", ".flac": "audio/flac"}.get(p.src.suffix.lower(), "application/octet-stream")
            api.upload(p.flac_key, p.flac_path, "audio/flac")
            api.upload(p.original_key, p.src, ctype)
            report(api, job_id, status="running", message="registering")
            body = {"title": p.title}
            if p.position is not None:
                body["position"] = p.position
            if job.get("target_track_id"):  # an agent's upload aimed at an existing track (create_upload track_id)
                _, a = api._req("GET", f"/api/albums/{job['album_id']}?seen=0")
                track = next((t for t in (a or {}).get("tracks", []) if t["id"] == job["target_track_id"]), None)
                if not track:
                    raise SystemExit("the track this upload was for no longer exists")
            else:
                track = api.json("POST", f"/api/albums/{job['album_id']}/tracks", body)
            payload = version_payload(p, job.get("label") or None, None)
            payload.pop("codec", None); payload.pop("sample_fmt", None)
            v = api.json("POST", f"/api/tracks/{track['id']}/versions", payload)
            api._req("DELETE", f"/api/objects/{urllib.parse.quote(job['key'])}")
            report(api, job_id, status="done", message=f"{track['title']} → v{v['version_number']}", track_id=track["id"], version_id=v["id"])
            return True
        except SystemExit as e:  # die() inside the pipeline (e.g. MD5 mismatch, float file)
            report(api, job_id, status="error", message=str(getattr(e, "code", e)) or "ingest failed")
        except Exception as e:
            traceback.print_exc()
            report(api, job_id, status="error", message=f"{type(e).__name__}: {e}")
    return False


def worker() -> None:
    while True:
        job = jobs.get()
        ok = False
        try:
            ok = run_job(job)
        except Exception:  # e.g. the Worker unreachable for the first progress report; keep serving the queue
            traceback.print_exc()
        finally:
            with ids_lock:
                pending.discard(job["job_id"])
                if ok:
                    finished.add(job["job_id"])
            jobs.task_done()


class Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/ping":
            self._send(200, {"ok": True, "queued": jobs.qsize()})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/ingest":
            return self._send(404, {"error": "not found"})
        n = int(self.headers.get("content-length") or 0)
        try:
            job = json.loads(self.rfile.read(n) or b"{}")
        except json.JSONDecodeError:
            return self._send(400, {"error": "bad json"})
        for k in ("job_id", "key", "filename", "album_id", "api", "token"):
            if not job.get(k):
                return self._send(400, {"error": f"missing {k}"})
        with ids_lock:
            duplicate = job["job_id"] in pending or job["job_id"] in finished
            if not duplicate:
                pending.add(job["job_id"])
        if duplicate:
            print(f"job {job['job_id']} is already queued, running or done here; ignoring the repeat", flush=True)
            return self._send(202, {"accepted": job["job_id"], "duplicate": True, "queued": jobs.qsize()})
        jobs.put(job)
        self._send(202, {"accepted": job["job_id"], "queued": jobs.qsize()})

    def log_message(self, fmt, *args):  # quieter logs
        print("%s - %s" % (self.address_string(), fmt % args))


if __name__ == "__main__":
    need_tools()
    threading.Thread(target=worker, daemon=True).start()
    print("playerr ingest container listening on :8080", flush=True)
    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
