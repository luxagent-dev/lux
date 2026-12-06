BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- History pages, record lists and project lookups read an account's newest
-- records of one kind. Without this index each read sorts all of them.
CREATE INDEX IF NOT EXISTS lux_records_sequence ON lux_records(owner,kind,sequence DESC);
INSERT INTO lux_migrations VALUES(63) ON CONFLICT DO NOTHING;
COMMIT;
