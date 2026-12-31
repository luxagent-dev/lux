BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The background check looks for fix runs every minute, and the project page
-- lists them. They are few, but without this index each lookup reads every run.
CREATE INDEX IF NOT EXISTS lux_runs_repair ON lux_records(owner,(data#>>'{repair,findingId}'),sequence DESC) WHERE kind='run' AND data ? 'repair';
INSERT INTO lux_migrations VALUES(101) ON CONFLICT DO NOTHING;
COMMIT;
