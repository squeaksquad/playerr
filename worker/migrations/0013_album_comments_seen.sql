-- When the admin last opened the album; the album list counts client comments
-- posted after it as new. Existing albums start as seen, so nothing old shows
-- up as new.
ALTER TABLE albums ADD COLUMN comments_seen_at TEXT;
UPDATE albums SET comments_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
