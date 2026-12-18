BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- changed_at: when a dispatch tick last changed rows. Periodic checks repeat
-- only after a change. idle_until: the cron skips the database until then
-- unless a write wakes it, so health stays current through that time.
ALTER TABLE lux_reconciliation_health
  ADD COLUMN IF NOT EXISTS changed_at timestamptz,
  ADD COLUMN IF NOT EXISTS idle_until timestamptz;
INSERT INTO lux_migrations VALUES(82) ON CONFLICT DO NOTHING;
COMMIT;
