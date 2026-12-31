BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The background checks look for runs whose evidence expired. Ordering the runs
-- by the time their retention counts from lets them skip every newer run. The
-- index it replaces held the same runs in the order they were created.
CREATE INDEX IF NOT EXISTS lux_runs_expiry ON lux_records((COALESCE(data->>'completedAt',data->>'updatedAt',data->>'createdAt')))
  WHERE kind='run' AND data->>'evidenceSweptFor' IS DISTINCT FROM
    COALESCE(data->>'completedAt',data->>'updatedAt',data->>'createdAt');
DROP INDEX IF EXISTS lux_runs_cleanup_pending;
INSERT INTO lux_migrations VALUES(104) ON CONFLICT DO NOTHING;
COMMIT;
