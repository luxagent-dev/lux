BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
ALTER TABLE lux_webhooks DROP CONSTRAINT IF EXISTS lux_webhooks_kind_check;
ALTER TABLE lux_webhooks ADD CONSTRAINT lux_webhooks_kind_check
  CHECK(kind IN ('automation','github','slack','discord','email'));
INSERT INTO lux_migrations VALUES(43) ON CONFLICT DO NOTHING;
COMMIT;
