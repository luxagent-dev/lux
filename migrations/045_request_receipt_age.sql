BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The scheduled sweep finds old request receipts without reading the table.
CREATE INDEX IF NOT EXISTS lux_customer_requests_created ON lux_customer_requests(created_at);
INSERT INTO lux_migrations VALUES(45) ON CONFLICT DO NOTHING;
COMMIT;
