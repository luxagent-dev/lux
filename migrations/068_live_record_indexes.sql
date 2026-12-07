BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The minute cron looks for due schedules, unfinished runs and automation
-- settings across every account. The primary key starts with owner, so each
-- of these reads used to scan the whole key, evidence and events included.
-- These partial indexes hold only the rows those reads need.
CREATE INDEX IF NOT EXISTS lux_agents_schedule ON lux_records(((data->>'nextRunAt')::bigint))
  WHERE kind='agent' AND data->>'archivedAt' IS NULL;
CREATE INDEX IF NOT EXISTS lux_runs_unfinished ON lux_records(sequence)
  WHERE kind='run' AND data->>'state' NOT IN ('completed','stopped','failed');
CREATE INDEX IF NOT EXISTS lux_projects_owner ON lux_records(owner) WHERE kind='project';
INSERT INTO lux_migrations VALUES(68) ON CONFLICT DO NOTHING;
COMMIT;
