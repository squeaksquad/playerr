-- Sign in a new device from one that is already signed in: the new device
-- shows a short code, a signed-in admin approves it, and the new device
-- (which alone holds the poll secret) claims a session. Ten minutes, one use.
CREATE TABLE admin_device_codes (
  code        TEXT PRIMARY KEY,
  poll_hash   TEXT NOT NULL,   -- SHA-256 hex of the secret only the requesting device has
  device      TEXT NOT NULL,   -- what the requesting device called itself, shown to the approver
  approved_by TEXT,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  claimed_at  TEXT
);
