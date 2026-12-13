-- Client approval of an album. Approving (from an album link that allows
-- downloads, once a deliverables link is set) unlocks the deliverables button.
-- approved_share_id records which link approved; NULL with approved_at set
-- means the admin marked it approved.
ALTER TABLE albums ADD COLUMN approved_at TEXT;
ALTER TABLE albums ADD COLUMN approved_by TEXT;
ALTER TABLE albums ADD COLUMN approved_share_id TEXT;
