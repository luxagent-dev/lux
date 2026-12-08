BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The daily credit limit sums reservations from the last 24 hours. Existing
-- reservations predate the limit, so they do not count toward it.
ALTER TABLE lux_prepaid_reservations ADD COLUMN IF NOT EXISTS created_at timestamptz;
UPDATE lux_prepaid_reservations SET created_at='epoch' WHERE created_at IS NULL;
ALTER TABLE lux_prepaid_reservations
  ALTER COLUMN created_at SET DEFAULT now(),
  ALTER COLUMN created_at SET NOT NULL;
CREATE INDEX IF NOT EXISTS lux_prepaid_reservations_created ON lux_prepaid_reservations(created_at);
INSERT INTO lux_migrations VALUES(74) ON CONFLICT DO NOTHING;
COMMIT;
