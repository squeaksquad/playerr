-- An optional name for the album's and each track's own deliverables link
-- ("Mastering deliverables"), shown on its button instead of "Deliverables".
-- NULL: the default.
ALTER TABLE albums ADD COLUMN deliverables_label TEXT;
ALTER TABLE tracks ADD COLUMN deliverables_label TEXT;
