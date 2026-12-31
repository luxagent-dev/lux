BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- A finding page lists the newest findings of its project. The index had the
-- page address before the order, so every finding of the project was read and
-- sorted. Nothing looks up findings by address.
DROP INDEX IF EXISTS lux_findings_project;
CREATE INDEX lux_findings_project ON lux_records(owner,(data->>'projectId'),sequence DESC) WHERE kind='finding';
-- Postgres picks an index on an expression only when it knows its values.
ANALYZE lux_records;
INSERT INTO lux_migrations VALUES(106) ON CONFLICT DO NOTHING;
COMMIT;
