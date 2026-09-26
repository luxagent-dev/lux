BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
ALTER TABLE lux_webhooks ADD COLUMN IF NOT EXISTS slack_team_id text;
ALTER TABLE lux_webhooks ADD COLUMN IF NOT EXISTS slack_channel_id text;
INSERT INTO lux_migrations VALUES(18) ON CONFLICT DO NOTHING;
COMMIT;
