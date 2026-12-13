-- An upload marked "Rough": the version its job creates is marked rough when ingest reports it.
ALTER TABLE ingest_jobs ADD COLUMN rough INTEGER NOT NULL DEFAULT 0;
