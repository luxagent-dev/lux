BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- A usage event is pending until Metronome accepts it (delivered) or its
-- last allowed attempt fails (failed). Transitions are in src/prepaid.ts.
ALTER TABLE lux_metronome_usage_events
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS last_error text;
UPDATE lux_metronome_usage_events SET status='delivered'
  WHERE delivered_at IS NOT NULL AND status<>'delivered';
ALTER TABLE lux_metronome_usage_events
  DROP CONSTRAINT IF EXISTS lux_metronome_usage_events_status_check;
ALTER TABLE lux_metronome_usage_events
  ADD CONSTRAINT lux_metronome_usage_events_status_check
  CHECK(status IN ('pending','delivered','failed')
    AND (status='delivered')=(delivered_at IS NOT NULL));
DROP INDEX IF EXISTS lux_metronome_usage_pending;
CREATE INDEX IF NOT EXISTS lux_metronome_usage_due
  ON lux_metronome_usage_events(next_attempt_at) WHERE status<>'delivered';
INSERT INTO lux_migrations VALUES(85) ON CONFLICT DO NOTHING;
COMMIT;
