-- Clients who asked to be emailed when an album's deliverables are ready
-- (a deliverables link is set and the album is approved). One row per album
-- and address; notified_at is set once the email went out (or the link the
-- request came through stopped working).
CREATE TABLE deliverables_requests (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  album_id    TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  share_id    TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  email       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  notified_at TEXT,
  UNIQUE (album_id, email)
);
CREATE INDEX deliverables_requests_pending ON deliverables_requests(album_id, notified_at);
CREATE INDEX tracks_approved ON tracks(approved_at);
