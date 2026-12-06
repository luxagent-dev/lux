BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Finding history and fix checks find runs by the finding they check, native
-- or legacy. Index that exact expression; nothing reads the old fixCheck-only
-- index.
CREATE INDEX IF NOT EXISTS lux_runs_check_finding ON lux_records(owner,(COALESCE(data->'nativeCheck'->>'findingId',data->'fixCheck'->>'findingId'))) WHERE kind='run';
DROP INDEX IF EXISTS lux_runs_fix_finding;
INSERT INTO lux_migrations VALUES(64) ON CONFLICT DO NOTHING;
COMMIT;
