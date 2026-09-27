BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
ALTER TABLE lux_webhooks ADD COLUMN IF NOT EXISTS slack_mentions_enabled boolean NOT NULL DEFAULT false;
INSERT INTO lux_migrations VALUES(24) ON CONFLICT DO NOTHING;
COMMIT;
