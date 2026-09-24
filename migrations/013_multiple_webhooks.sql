BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
ALTER TABLE lux_webhooks DROP CONSTRAINT IF EXISTS lux_webhooks_owner_key;
CREATE UNIQUE INDEX IF NOT EXISTS lux_webhooks_owner_kind ON lux_webhooks(owner,kind);
INSERT INTO lux_migrations VALUES(13) ON CONFLICT DO NOTHING;
COMMIT;
