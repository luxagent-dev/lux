BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
ALTER TABLE lux_webhooks ADD COLUMN IF NOT EXISTS channel_name text;
ALTER TABLE lux_webhooks ADD COLUMN IF NOT EXISTS workspace_name text;
ALTER TABLE lux_webhooks ADD COLUMN IF NOT EXISTS connected_user_id text;
ALTER TABLE lux_webhooks ADD COLUMN IF NOT EXISTS configuration_url text;
ALTER TABLE lux_webhooks ADD COLUMN IF NOT EXISTS oauth_managed boolean NOT NULL DEFAULT false;
INSERT INTO lux_migrations VALUES(14) ON CONFLICT DO NOTHING;
COMMIT;
