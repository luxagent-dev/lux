BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_evidence_retention (
  owner text PRIMARY KEY,
  days integer NOT NULL DEFAULT 30 CHECK(days BETWEEN 1 AND 365)
);
ALTER TABLE lux_records ADD COLUMN IF NOT EXISTS evidence_cleanup_attempted_at timestamptz;
INSERT INTO lux_migrations VALUES(22) ON CONFLICT DO NOTHING;
COMMIT;
