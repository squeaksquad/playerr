-- Client approval of a single track, per version. Approving from any share
-- link records which version was approved, by whom and through which link
-- (approved_share_id NULL with approved_at set means the admin did it).
-- Track approvals don't unlock deliverables; approving the whole album does,
-- and it approves every track not yet approved (its newest version).
ALTER TABLE tracks ADD COLUMN approved_at TEXT;
ALTER TABLE tracks ADD COLUMN approved_by TEXT;
ALTER TABLE tracks ADD COLUMN approved_version_id TEXT;
ALTER TABLE tracks ADD COLUMN approved_share_id TEXT;
