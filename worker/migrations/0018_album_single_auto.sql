-- Single by default when an album has exactly one track. single_auto = 1: `single` follows the
-- track count (kept in step by the routes that add or remove tracks); 0: the admin chose.
ALTER TABLE albums ADD COLUMN single_auto INTEGER NOT NULL DEFAULT 1;
UPDATE albums SET single_auto = 0 WHERE single = 1;
UPDATE albums SET single = ((SELECT COUNT(*) FROM tracks t WHERE t.album_id = albums.id) = 1) WHERE single_auto = 1;
-- A one-track album whose track is already approved is now an approved single.
-- (Waiting "email me" requests go out with the next cron sweep.)
UPDATE albums SET
  approved_at = (SELECT t.approved_at FROM tracks t WHERE t.album_id = albums.id),
  approved_by = (SELECT t.approved_by FROM tracks t WHERE t.album_id = albums.id),
  approved_share_id = (SELECT t.approved_share_id FROM tracks t WHERE t.album_id = albums.id)
WHERE single_auto = 1 AND single = 1 AND approved_at IS NULL
  AND EXISTS (SELECT 1 FROM tracks t WHERE t.album_id = albums.id AND t.approved_at IS NOT NULL);
