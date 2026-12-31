BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- A successful deployment and admission of its agent run are independent.
-- Older rows have no reliable revision or GitHub timestamp.
ALTER TABLE lux_deployment_events
  ADD COLUMN production_sha text,
  ADD COLUMN production_created_at timestamptz,
  ADD COLUMN production_success_at timestamptz,
  ADD COLUMN production_project_id uuid,
  ADD COLUMN production_repository_id bigint,
  ADD COLUMN production_installation_id bigint,
  ADD COLUMN fix_checks integer NOT NULL DEFAULT 0,
  ADD COLUMN fix_attempt_at timestamptz,
  ADD COLUMN fix_retry_at timestamptz;
CREATE INDEX lux_latest_production ON lux_deployment_events(rule_id,production_success_at DESC,status_id DESC)
  WHERE production_success_at IS NOT NULL;

-- An unrelated commit or a refused check does not consume a paid slot.
-- A new deployment or a new request gets a fresh decision.
CREATE TABLE lux_deployment_fix_attempts (
  rule_id uuid NOT NULL,
  deployment_id bigint NOT NULL,
  finding_id uuid NOT NULL,
  requested_at text NOT NULL,
  retry_at timestamptz,
  blocked_by uuid,
  PRIMARY KEY(rule_id,deployment_id,finding_id),
  FOREIGN KEY(rule_id,deployment_id) REFERENCES lux_deployment_events ON DELETE CASCADE
);

INSERT INTO lux_migrations VALUES(111);
COMMIT;
