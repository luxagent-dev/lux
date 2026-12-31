BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Keep the webhook's deduplication key while the directory is unavailable.
-- A retry may only run for the original installation and agent.
ALTER TABLE lux_deployment_events
  DROP CONSTRAINT lux_deployment_events_result_check,
  ADD CONSTRAINT lux_deployment_events_result_check CHECK (result IN ('queued','skipped','pending')),
  ADD COLUMN next_attempt_at timestamptz,
  ADD COLUMN retry_agent_id uuid,
  ADD COLUMN retry_installation_id bigint,
  ADD COLUMN retry_repository text,
  ADD CHECK (result <> 'pending' OR
    (next_attempt_at IS NOT NULL AND retry_agent_id IS NOT NULL
      AND retry_installation_id IS NOT NULL AND retry_repository IS NOT NULL));
CREATE INDEX lux_deployment_events_pending ON lux_deployment_events(next_attempt_at)
  WHERE result='pending';
INSERT INTO lux_migrations(version) VALUES(98);
COMMIT;
