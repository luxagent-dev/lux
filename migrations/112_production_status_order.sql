BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- Track independent maxima across all successful statuses, including
-- deployments that went live more than once. Never use delivery time.
ALTER TABLE lux_deployment_rules
  ADD COLUMN latest_timed_at timestamptz,
  ADD COLUMN latest_timed_id bigint,
  ADD COLUMN latest_untimed_id bigint,
  ADD COLUMN highest_status_id bigint;

UPDATE lux_deployment_rules r SET
  (latest_timed_at,latest_timed_id) = (
    SELECT production_success_at,status_id FROM lux_deployment_events
    WHERE rule_id=r.id AND production_success_at IS NOT NULL
    ORDER BY production_success_at DESC,status_id DESC LIMIT 1
  ),
  (latest_untimed_id,highest_status_id) = (
    SELECT max(status_id) FILTER (WHERE production_success_at IS NULL),max(status_id)
    FROM lux_deployment_events WHERE rule_id=r.id
  )
WHERE r.environment='production';

CREATE INDEX lux_production_status ON lux_deployment_events(rule_id,status_id);
INSERT INTO lux_migrations VALUES(112);
COMMIT;
