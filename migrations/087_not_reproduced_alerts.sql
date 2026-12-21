BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Tells people who got a bug alert that the second check couldn't reproduce it.
ALTER TABLE lux_webhook_deliveries DROP CONSTRAINT IF EXISTS lux_webhook_delivery_subject;
ALTER TABLE lux_webhook_deliveries ADD CONSTRAINT lux_webhook_delivery_subject
  CHECK ((finding_id IS NOT NULL AND event_key IS NULL) OR
    (finding_id IS NULL AND event_key IS NOT NULL AND event_type IN ('run.failed','schedule.completed','cost.threshold','finding.not_reproduced') AND event_payload IS NOT NULL));
INSERT INTO lux_migrations VALUES(87) ON CONFLICT DO NOTHING;
COMMIT;
