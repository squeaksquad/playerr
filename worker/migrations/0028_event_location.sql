-- Where and on what an event came from, for the admin's Activity view: the
-- general area Cloudflare places the request in (country code, region, city;
-- never the address) and a rough device ("iPhone · Safari"). NULL on events
-- from before this migration, and where Cloudflare doesn't know.
ALTER TABLE events ADD COLUMN country TEXT;
ALTER TABLE events ADD COLUMN region  TEXT;
ALTER TABLE events ADD COLUMN city    TEXT;
ALTER TABLE events ADD COLUMN device  TEXT;
