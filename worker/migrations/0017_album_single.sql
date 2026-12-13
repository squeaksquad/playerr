-- A single: its one track's approval is the album's approval (admin switch, off by default).
ALTER TABLE albums ADD COLUMN single INTEGER NOT NULL DEFAULT 0;
