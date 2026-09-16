BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE INDEX IF NOT EXISTS lux_findings_project ON lux_records(owner,(data->>'projectId'),(data->>'surface'),sequence DESC) WHERE kind='finding';
CREATE INDEX IF NOT EXISTS lux_findings_original ON lux_records(owner,(data->>'duplicateOf')) WHERE kind='finding';
CREATE INDEX IF NOT EXISTS lux_runs_fix_finding ON lux_records(owner,(data->'fixCheck'->>'findingId')) WHERE kind='run';
INSERT INTO lux_migrations VALUES(7) ON CONFLICT DO NOTHING;
COMMIT;
