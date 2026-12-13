-- Collaborators move from albums.collaborators (a JSON list, migration 0022)
-- to their own rows, so each can have a name and permissions. A collaborator
-- signs in with the address they were added with to listen; one marked
-- can_add_links can also add deliverables links (multitracks from the mix
-- engineer, say). albums.collaborators is left in place, emptied and unused.
CREATE TABLE collaborators (
  id            TEXT PRIMARY KEY,
  album_id      TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  email         TEXT NOT NULL,             -- lowercased
  name          TEXT,                      -- shown to clients beside their links ("Jane, mix")
  can_add_links INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  UNIQUE (album_id, email)
);
INSERT OR IGNORE INTO collaborators (id, album_id, email, created_at)
  SELECT lower(hex(randomblob(16))), a.id, lower(j.value), a.updated_at
    FROM albums a, json_each(a.collaborators) j
   WHERE a.collaborators IS NOT NULL AND json_valid(a.collaborators) AND j.type = 'text';
UPDATE albums SET collaborators = NULL;

-- Behind a signed-in collaborator's player is a share link (album scope)
-- marked with their id. It is never emailed or listed: /m hands its token to
-- the signed-in collaborator only. It can't approve, and removing the
-- collaborator revokes it.
ALTER TABLE shares ADD COLUMN collaborator_id TEXT;
CREATE INDEX shares_collaborator ON shares(collaborator_id);

-- Deliverables links a collaborator added: for the whole album (track_id NULL)
-- or one track. Clients see them under the same rules as the engineer's own
-- links (album or track approved, on links that allow downloads).
CREATE TABLE deliverable_links (
  id              TEXT PRIMARY KEY,
  album_id        TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  track_id        TEXT REFERENCES tracks(id) ON DELETE CASCADE,
  collaborator_id TEXT NOT NULL REFERENCES collaborators(id) ON DELETE CASCADE,
  label           TEXT NOT NULL,
  url             TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX deliverable_links_album ON deliverable_links(album_id);
CREATE INDEX deliverable_links_track ON deliverable_links(track_id);
CREATE INDEX deliverable_links_collaborator ON deliverable_links(collaborator_id);

-- A collaborator signs in with a one-time code to the address they were added
-- with. Their session is separate from admin sessions (its own cookie and
-- table), so it can never reach /api; it opens only /m and /projects.
CREATE TABLE member_sessions (
  id_hash      TEXT PRIMARY KEY,   -- SHA-256 of the cookie value
  email        TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX member_sessions_email ON member_sessions(email);
