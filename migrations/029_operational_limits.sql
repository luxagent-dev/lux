BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- One bounded quota row per platform operation; no log content is stored in PostgreSQL.
CREATE TABLE IF NOT EXISTS lux_operational_limits (
  owner text PRIMARY KEY,
  day date NOT NULL DEFAULT CURRENT_DATE,
  daily_count integer NOT NULL DEFAULT 0,
  window_start timestamptz NOT NULL DEFAULT now(),
  window_count integer NOT NULL DEFAULT 0
);
INSERT INTO lux_migrations VALUES(29) ON CONFLICT DO NOTHING;
COMMIT;
