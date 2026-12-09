BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Monthly allowances are money, not run time. Minute values have no dollar
-- equivalent, so accounts start at the default and this month's ledger restarts.
ALTER TABLE lux_limits DROP COLUMN monthly_minutes,
  ADD COLUMN monthly_cents integer NOT NULL DEFAULT 10000 CHECK(monthly_cents BETWEEN 1 AND 100000000);
ALTER TABLE lux_allowances DROP COLUMN monthly_minutes,
  ADD COLUMN monthly_cents integer NOT NULL DEFAULT 10000 CHECK(monthly_cents BETWEEN 1 AND 100000000);
ALTER TABLE lux_project_limits DROP COLUMN monthly_minutes,
  ADD COLUMN monthly_cents integer CHECK(monthly_cents BETWEEN 0 AND 100000000);
ALTER TABLE lux_usage RENAME COLUMN minutes TO cents;
UPDATE lux_usage SET cents=0;
-- Open reservations hold nothing; settlement charges their actual cost.
ALTER TABLE lux_reservations
  ADD COLUMN reserved_cents integer NOT NULL DEFAULT 0 CHECK(reserved_cents>=0),
  ADD COLUMN charged_cents integer CHECK(charged_cents>=0);
UPDATE lux_reservations SET charged_cents=0 WHERE settled_at IS NOT NULL;
INSERT INTO lux_migrations VALUES(80) ON CONFLICT DO NOTHING;
COMMIT;
