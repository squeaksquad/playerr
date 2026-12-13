-- Email notifications for an admin address. No row = no notifications until
-- the admin saves settings. The *_checked_at columns are cursors: each run
-- reports what happened after them and moves them forward, so nothing is
-- sent twice and turning a type on doesn't send a backlog.
CREATE TABLE notification_prefs (
  email               TEXT PRIMARY KEY REFERENCES admin_users(email) ON DELETE CASCADE,
  comments            TEXT NOT NULL DEFAULT 'daily' CHECK (comments IN ('off', 'hourly', 'daily')),
  downloads           TEXT NOT NULL DEFAULT 'instant' CHECK (downloads IN ('off', 'instant', 'daily')),
  approvals           INTEGER NOT NULL DEFAULT 1,
  digest_hour         INTEGER NOT NULL DEFAULT 9 CHECK (digest_hour BETWEEN 0 AND 23),
  timezone            TEXT NOT NULL DEFAULT 'UTC',
  comments_checked_at  TEXT NOT NULL,
  downloads_checked_at TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE INDEX comments_created ON comments(created_at);
CREATE INDEX events_kind_at ON events(kind, at);
