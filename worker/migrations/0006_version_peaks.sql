-- Waveform overview: 1024 peak levels per version (max |sample| over every
-- channel in each slice, 0–255 linear), base64. Computed at ingest; older
-- versions are filled in with `playerr_ingest.py --backfill-peaks`.
ALTER TABLE versions ADD COLUMN peaks TEXT;
