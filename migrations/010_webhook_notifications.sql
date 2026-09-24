BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
ALTER TABLE lux_webhooks ADD COLUMN IF NOT EXISTS last_test_at timestamptz;
ALTER TABLE lux_webhooks ADD COLUMN IF NOT EXISTS mention_id text;
INSERT INTO lux_migrations VALUES(10) ON CONFLICT DO NOTHING;
COMMIT;
