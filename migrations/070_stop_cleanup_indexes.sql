BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The minute health check finds runs that still need stop cleanup. Without
-- these partial indexes it reads every run ever created. They hold only runs
-- and resources whose cleanup is unfinished. Keep lux_runs_stop_cleanup equal
-- to stopCleanupRun in src/operation-backlog.ts.
CREATE INDEX IF NOT EXISTS lux_runs_stop_cleanup ON lux_records(sequence)
  WHERE kind='run' AND (data->>'uncertainWrite'='true' OR (data->'apiVault' IS NOT NULL AND data#>>'{apiVault,state}' IS DISTINCT FROM 'deleted') OR data->>'state' IN ('stopping','cleaning'));
CREATE INDEX IF NOT EXISTS lux_resources_unfinished ON lux_records(owner)
  WHERE kind='resource' AND data->>'state'<>'complete';
INSERT INTO lux_migrations VALUES(70) ON CONFLICT DO NOTHING;
COMMIT;
