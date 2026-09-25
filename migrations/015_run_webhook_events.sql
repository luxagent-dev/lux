BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
ALTER TABLE lux_webhook_deliveries ALTER COLUMN finding_id DROP NOT NULL;
ALTER TABLE lux_webhook_deliveries ADD COLUMN IF NOT EXISTS event_type text;
ALTER TABLE lux_webhook_deliveries ADD COLUMN IF NOT EXISTS event_key text;
ALTER TABLE lux_webhook_deliveries ADD COLUMN IF NOT EXISTS event_payload jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS lux_webhook_other_event
  ON lux_webhook_deliveries(webhook_id,event_type,event_key)
  WHERE event_key IS NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='lux_webhook_delivery_subject') THEN
    ALTER TABLE lux_webhook_deliveries ADD CONSTRAINT lux_webhook_delivery_subject
      CHECK ((finding_id IS NOT NULL AND event_key IS NULL) OR
        (finding_id IS NULL AND event_key IS NOT NULL AND event_type IN ('run.failed','schedule.completed') AND event_payload IS NOT NULL));
  END IF;
END $$;
INSERT INTO lux_migrations VALUES(15) ON CONFLICT DO NOTHING;
COMMIT;
