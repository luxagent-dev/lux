BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The minute cron deletes old action grants and uses by these timestamps.
-- Without these indexes each delete reads the whole table.
CREATE INDEX IF NOT EXISTS lux_action_grants_revoked ON lux_action_grants(revoked_at) WHERE revoked_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS lux_action_grants_expiry ON lux_action_grants(expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS lux_action_uses_used ON lux_action_uses(used_at);
INSERT INTO lux_migrations VALUES(66) ON CONFLICT DO NOTHING;
COMMIT;
