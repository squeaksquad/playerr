-- Where the container should call back for this job (the Worker's origin at
-- creation time), so jobs can be re-dispatched after a container restart.
ALTER TABLE ingest_jobs ADD COLUMN callback_base TEXT;
