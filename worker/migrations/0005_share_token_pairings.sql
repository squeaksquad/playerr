-- Share tokens encrypted with SHARE_SECRET so the admin page can copy a
-- link again; the hash is still what public requests are matched on.
ALTER TABLE shares ADD COLUMN token_enc TEXT;

-- QR handoff: a screen shows a short-lived code, a phone claims it with a share URL.
CREATE TABLE pairings (
  code       TEXT PRIMARY KEY,
  url        TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  claimed_at TEXT
);
