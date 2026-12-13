-- Per-track deliverables (a single released from an album): a link shown on
-- that track's card once the track is approved, on links that allow downloads.
-- The album's own link (albums.deliverables_url) still unlocks with the album.
ALTER TABLE tracks ADD COLUMN deliverables_url TEXT;

-- "Email me when ready" can be for one track: track_id set, else the album.
-- A track request is answered by the track's link, or by the album's once the
-- album is approved. One waiting row per album, track and address, kept by the
-- route (NULL track_ids would slip past a UNIQUE), so the old UNIQUE goes and
-- the table is rebuilt with its rows.
PRAGMA defer_foreign_keys = true;
CREATE TABLE deliverables_requests_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  album_id    TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  track_id    TEXT REFERENCES tracks(id) ON DELETE CASCADE,
  share_id    TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  email       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  notified_at TEXT
);
INSERT INTO deliverables_requests_new (id, album_id, share_id, email, created_at, notified_at)
  SELECT id, album_id, share_id, email, created_at, notified_at FROM deliverables_requests;
DROP TABLE deliverables_requests;
ALTER TABLE deliverables_requests_new RENAME TO deliverables_requests;
CREATE INDEX deliverables_requests_pending ON deliverables_requests(album_id, notified_at);
CREATE INDEX deliverables_requests_track ON deliverables_requests(track_id);
