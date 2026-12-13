-- Admin sign-in with passkeys (WebAuthn), handled by the Worker itself.
-- A passkey sign-in (or the Access hand-off at /auth/access) creates a
-- session; the browser holds only the session's random id in an HttpOnly
-- cookie, and the database only its SHA-256.
CREATE TABLE admin_passkeys (
  id           TEXT PRIMARY KEY,  -- credential id, base64url
  public_key   TEXT NOT NULL,     -- COSE public key, base64url
  counter      INTEGER NOT NULL DEFAULT 0,
  transports   TEXT,              -- JSON array, as the authenticator reported
  name         TEXT NOT NULL,
  created_by   TEXT NOT NULL,     -- who was signed in when it was added
  created_at   TEXT NOT NULL,
  last_used_at TEXT
);

CREATE TABLE admin_sessions (
  id_hash      TEXT PRIMARY KEY,  -- SHA-256 hex of the cookie value
  admin        TEXT NOT NULL,     -- "passkey:<name>" or the Access email
  passkey_id   TEXT,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX admin_sessions_passkey ON admin_sessions(passkey_id);

-- One-use WebAuthn challenges, five minutes.
CREATE TABLE webauthn_challenges (
  id         TEXT PRIMARY KEY,
  challenge  TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('register', 'login')),
  expires_at TEXT NOT NULL
);
