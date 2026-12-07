BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The minute cron settles reservations that are still open. Settled rows are
-- kept for billing history, so these partial indexes hold only open ones.
CREATE INDEX IF NOT EXISTS lux_reservations_unsettled ON lux_reservations(run_id) WHERE settled_at IS NULL;
CREATE INDEX IF NOT EXISTS lux_prepaid_reservations_unsettled ON lux_prepaid_reservations(run_id) WHERE settled_at IS NULL;
INSERT INTO lux_migrations VALUES(69) ON CONFLICT DO NOTHING;
COMMIT;
