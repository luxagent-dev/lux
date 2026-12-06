BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- These tables keep a row for every run, but callers look them up by account,
-- run or pending state. Without these indexes each lookup reads all history.
-- The worker index stays small because it holds only live rows. Commands are
-- read by run while pending and again when an expired run's data is purged.
CREATE INDEX IF NOT EXISTS lux_sessions_run ON lux_sessions(owner,run_id);
CREATE INDEX IF NOT EXISTS lux_jobs_live ON lux_jobs(owner) WHERE state<>'retired';
CREATE INDEX IF NOT EXISTS lux_commands_run ON lux_commands(run_id,created_at);
INSERT INTO lux_migrations VALUES(50) ON CONFLICT DO NOTHING;
COMMIT;
