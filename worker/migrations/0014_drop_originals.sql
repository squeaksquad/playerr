-- Original bounces are no longer kept: downloads are rebuilt from the FLAC as
-- WAV (or served as FLAC). A cron sweep decodes each version's FLAC, checks the
-- PCM MD5, then deletes the original and points original_key at the FLAC.
-- original_check: NULL = not yet checked, 'dropped', or the error that kept it.
ALTER TABLE versions ADD COLUMN original_check TEXT;

-- 'original' now means WAV. Existing links offered the original only; offer both.
UPDATE shares SET download_format = 'both' WHERE download_format = 'original';
