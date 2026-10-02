BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
ALTER TABLE lux_prepaid_purchases DROP CONSTRAINT IF EXISTS lux_prepaid_purchases_amount_cents_check;
ALTER TABLE lux_prepaid_purchases ADD CONSTRAINT lux_prepaid_purchases_amount_cents_check CHECK (amount_cents >= 100);
ALTER TABLE lux_limits ALTER COLUMN monthly_minutes SET DEFAULT 1450;
ALTER TABLE lux_allowances ALTER COLUMN monthly_minutes SET DEFAULT 1450;
INSERT INTO lux_migrations VALUES(25) ON CONFLICT DO NOTHING;
COMMIT;
