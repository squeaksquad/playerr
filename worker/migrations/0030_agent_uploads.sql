-- Uploads an agent starts through MCP (create_upload): the row exists before
-- the file, as 'awaiting_file', with a presigned PUT URL that expires at
-- expires_at. When the object lands it becomes 'queued' and runs like a
-- browser upload; if it never lands the cron marks it 'error'.
-- target_track_id: add the file as a new version of that track instead of
-- matching a track by title. SQLite can't change a CHECK, so the table is
-- rebuilt with its rows and indexes.
PRAGMA defer_foreign_keys = true;
CREATE TABLE ingest_jobs_new (
  id              TEXT PRIMARY KEY,
  album_id        TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  key             TEXT NOT NULL,
  filename        TEXT NOT NULL,
  label           TEXT,
  status          TEXT NOT NULL CHECK (status IN ('awaiting_file', 'queued', 'running', 'done', 'error')),
  message         TEXT,
  track_id        TEXT,
  version_id      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  callback_base   TEXT,
  rough           INTEGER NOT NULL DEFAULT 0,
  expires_at      TEXT,
  target_track_id TEXT
);
INSERT INTO ingest_jobs_new (id, album_id, key, filename, label, status, message, track_id, version_id, created_at, updated_at, callback_base, rough)
  SELECT id, album_id, key, filename, label, status, message, track_id, version_id, created_at, updated_at, callback_base, rough FROM ingest_jobs;
DROP TABLE ingest_jobs;
ALTER TABLE ingest_jobs_new RENAME TO ingest_jobs;
CREATE INDEX ingest_jobs_album ON ingest_jobs(album_id, created_at);
CREATE INDEX ingest_jobs_awaiting ON ingest_jobs(status) WHERE status = 'awaiting_file';
