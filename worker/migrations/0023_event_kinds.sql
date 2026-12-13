-- Events gain a 'deliverables' kind (a client opened the album's deliverables
-- link, through /s/:token/deliverables) and `via`: 'zip' for a file sent in a
-- "Download all" zip, NULL for a single download. SQLite can't change a CHECK,
-- so the table is rebuilt with its rows and indexes.
PRAGMA defer_foreign_keys = true;
CREATE TABLE events_new (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  share_id   TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('open', 'play', 'download', 'deliverables')),
  version_id TEXT REFERENCES versions(id) ON DELETE SET NULL,
  ip_hash    TEXT,
  at         TEXT NOT NULL,
  via        TEXT
);
INSERT INTO events_new (id, share_id, kind, version_id, ip_hash, at)
  SELECT id, share_id, kind, version_id, ip_hash, at FROM events;
DROP TABLE events;
ALTER TABLE events_new RENAME TO events;
CREATE INDEX events_share ON events(share_id, at);
CREATE INDEX events_kind_at ON events(kind, at);
