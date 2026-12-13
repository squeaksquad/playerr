-- Browser uploads: one row per dropped file, updated by the ingest container.
CREATE TABLE ingest_jobs (
  id         TEXT PRIMARY KEY,
  album_id   TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  key        TEXT NOT NULL,            -- uploads/<uuid>/<filename> in R2, deleted when done
  filename   TEXT NOT NULL,
  label      TEXT,
  status     TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'error')),
  message    TEXT,
  track_id   TEXT,
  version_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ingest_jobs_album ON ingest_jobs(album_id, created_at);
