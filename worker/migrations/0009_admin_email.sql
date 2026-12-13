-- Admins are email addresses. Passkeys belong to one (and are created with it
-- as the WebAuthn user name), and a new device can sign in with a one-time
-- code sent to it. Seeded from passkeys added while signed in through
-- Cloudflare Access (created_by is then the Access email).
CREATE TABLE admin_users (
  email      TEXT PRIMARY KEY,   -- lowercased
  created_at TEXT NOT NULL
);
INSERT OR IGNORE INTO admin_users (email, created_at)
  SELECT lower(created_by), created_at FROM admin_passkeys WHERE created_by LIKE '%_@_%._%';

ALTER TABLE admin_passkeys ADD COLUMN email TEXT;
UPDATE admin_passkeys SET email = lower(created_by) WHERE created_by LIKE '%_@_%._%';

-- One pending code per address: SHA-256 of the 6 digits, five tries, ten minutes.
CREATE TABLE admin_email_codes (
  email      TEXT PRIMARY KEY,
  code_hash  TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  sent_at    TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- How a session signed in: passkey, email, access, device or (old rows) null.
ALTER TABLE admin_sessions ADD COLUMN via TEXT;
