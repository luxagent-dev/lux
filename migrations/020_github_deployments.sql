BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_github_installations (
  owner text NOT NULL,
  installation_id bigint NOT NULL,
  account_login text NOT NULL,
  github_user_id bigint NOT NULL,
  access_box text NOT NULL,
  refresh_box text,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,installation_id)
);
CREATE TABLE IF NOT EXISTS lux_deployment_rules (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  installation_id bigint NOT NULL,
  repository_id bigint NOT NULL,
  repository_name text NOT NULL,
  environment text NOT NULL DEFAULT 'production',
  agent_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  max_runs_per_day integer NOT NULL DEFAULT 5 CHECK (max_runs_per_day BETWEEN 1 AND 20),
  last_run_id uuid,
  last_result text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(owner,installation_id) REFERENCES lux_github_installations(owner,installation_id) ON DELETE CASCADE,
  UNIQUE(owner,repository_id,environment)
);
CREATE INDEX IF NOT EXISTS lux_deployment_rules_event ON lux_deployment_rules(installation_id,repository_id,environment) WHERE enabled;
CREATE TABLE IF NOT EXISTS lux_deployment_events (
  rule_id uuid NOT NULL REFERENCES lux_deployment_rules(id) ON DELETE CASCADE,
  deployment_id bigint NOT NULL,
  status_id bigint NOT NULL,
  run_id uuid,
  result text NOT NULL CHECK (result IN ('queued','skipped')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(rule_id,deployment_id)
);
INSERT INTO lux_migrations VALUES(20) ON CONFLICT DO NOTHING;
COMMIT;
