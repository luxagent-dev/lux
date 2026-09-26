BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_cost_alerts (
  owner text PRIMARY KEY,
  threshold_cents integer CHECK (threshold_cents BETWEEN 1 AND 100000000),
  alerted_month date,
  checked_at timestamptz
);
ALTER TABLE lux_webhook_deliveries DROP CONSTRAINT IF EXISTS lux_webhook_delivery_subject;
ALTER TABLE lux_webhook_deliveries ADD CONSTRAINT lux_webhook_delivery_subject
  CHECK ((finding_id IS NOT NULL AND event_key IS NULL) OR
    (finding_id IS NULL AND event_key IS NOT NULL AND event_type IN ('run.failed','schedule.completed','cost.threshold') AND event_payload IS NOT NULL));
INSERT INTO lux_migrations VALUES(23) ON CONFLICT DO NOTHING;
COMMIT;
