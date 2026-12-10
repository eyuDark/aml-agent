-- Durable job queue: one row per (queue, job_key), updated in place as a job is accepted,
-- scheduled, run, retried, and resolved. job_runs (001_core.sql) stays the append-only
-- per-attempt history; this table is what lets a crash between "enqueue() accepted the job"
-- and "a worker actually ran it" be recovered instead of silently dropped.
CREATE TABLE jobs (
  queue      TEXT NOT NULL,
  job_key    TEXT NOT NULL,
  payload    JSONB NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','dead_lettered')),
  attempts   INT NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (queue, job_key)
);
CREATE INDEX jobs_status ON jobs (status);
