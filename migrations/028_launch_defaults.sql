BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_launch_defaults (
  owner text PRIMARY KEY,
  settings jsonb NOT NULL DEFAULT '{}'
);
INSERT INTO lux_migrations VALUES(28) ON CONFLICT DO NOTHING;
COMMIT;
