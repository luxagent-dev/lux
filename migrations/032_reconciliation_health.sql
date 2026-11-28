BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_reconciliation_health (
  id text PRIMARY KEY CHECK (id='dispatch'),
  started_at timestamptz,
  completed_at timestamptz,
  failures integer NOT NULL DEFAULT 0 CHECK (failures>=0)
);
INSERT INTO lux_migrations VALUES(32) ON CONFLICT DO NOTHING;
COMMIT;
