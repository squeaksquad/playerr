-- Record which share link a comment arrived through (null for admin-authored).
ALTER TABLE comments ADD COLUMN share_id TEXT REFERENCES shares(id) ON DELETE SET NULL;
CREATE INDEX comments_share ON comments(share_id);
