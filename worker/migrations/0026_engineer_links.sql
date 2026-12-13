-- The engineer can add labeled deliverables links too ("Mixing deliverables"
-- beside the mastering link), for the album or one track, on top of the
-- album's and each track's own deliverables_url. They live in
-- deliverable_links with collaborator_id NULL, so the column loses its
-- NOT NULL; SQLite can't drop that in place, so the table is rebuilt with its
-- rows.
PRAGMA defer_foreign_keys = true;
CREATE TABLE deliverable_links_new (
  id              TEXT PRIMARY KEY,
  album_id        TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  track_id        TEXT REFERENCES tracks(id) ON DELETE CASCADE,
  collaborator_id TEXT REFERENCES collaborators(id) ON DELETE CASCADE,  -- NULL: the engineer's
  label           TEXT NOT NULL,
  url             TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
INSERT INTO deliverable_links_new SELECT id, album_id, track_id, collaborator_id, label, url, created_at, updated_at FROM deliverable_links;
DROP TABLE deliverable_links;
ALTER TABLE deliverable_links_new RENAME TO deliverable_links;
CREATE INDEX deliverable_links_album ON deliverable_links(album_id);
CREATE INDEX deliverable_links_track ON deliverable_links(track_id);
CREATE INDEX deliverable_links_collaborator ON deliverable_links(collaborator_id);
