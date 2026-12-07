BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Every API request counts against its account's per-minute budget, and each
-- new minute adds a counter row. Cleanup deletes one account's old minutes,
-- which the primary key (owner first) already finds. The separate time index
-- only added a write to every new counter row.
DROP INDEX IF EXISTS lux_request_rates_window;
INSERT INTO lux_migrations VALUES(72) ON CONFLICT DO NOTHING;
COMMIT;
