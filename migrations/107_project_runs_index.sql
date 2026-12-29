BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- A saved test, a project change and the start of a repository check look up
-- the runs of one project. Without this they open every run of the account.
CREATE INDEX IF NOT EXISTS lux_runs_project ON lux_records(owner,(data#>>'{snapshot,project,id}'),sequence DESC) WHERE kind='run';
-- Postgres picks an index on an expression only when it knows its values.
ANALYZE lux_records;
INSERT INTO lux_migrations VALUES(107) ON CONFLICT DO NOTHING;
COMMIT;
