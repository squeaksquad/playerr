-- A link to the album's full deliverables, stored elsewhere (e.g. a Dropbox
-- folder). Share pages whose link allows downloads show it as a button.
ALTER TABLE albums ADD COLUMN deliverables_url TEXT;
