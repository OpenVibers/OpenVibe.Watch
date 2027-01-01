-- phase: expand
-- What a Run check's job used (server/carriers/run.js): OpenVibe.Run's usage.seconds for the job, or the job's own
-- limit when Run did not say (a timeout, a lost reply, a failed read). NULL means no Run job was sent. A watch's
-- budget.checks_per_day counts the rows of the last 24 hours that have it. Only adds a column: the release before
-- this one never reads it, so a rollback keeps working.
ALTER TABLE check_runs ADD COLUMN IF NOT EXISTS run_seconds numeric(12,3);
