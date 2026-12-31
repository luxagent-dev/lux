BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The operator pages show the runs of a period and when a run last succeeded,
-- and refresh while they are open. Without these they read every saved run.
CREATE INDEX IF NOT EXISTS lux_runs_created ON lux_records((data->>'createdAt')) WHERE kind='run';
CREATE INDEX IF NOT EXISTS lux_runs_succeeded ON lux_records((data->>'completedAt'))
  WHERE kind='run' AND data->>'state'='completed';
-- Postgres picks an index on an expression only when it knows its values.
ANALYZE lux_records;
INSERT INTO lux_migrations VALUES(105) ON CONFLICT DO NOTHING;
COMMIT;
