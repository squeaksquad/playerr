-- Extra addresses (a producer, the mix engineer, the label) emailed when a
-- client approves this album. A JSON array of lowercase emails; NULL = none.
-- They get the approval email only, without the admin links.
ALTER TABLE albums ADD COLUMN collaborators TEXT;
