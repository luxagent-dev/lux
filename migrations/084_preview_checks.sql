BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
ALTER TABLE lux_deployment_rules DROP CONSTRAINT IF EXISTS lux_deployment_rules_environment_check;
ALTER TABLE lux_deployment_rules ADD CONSTRAINT lux_deployment_rules_environment_check
  CHECK(environment IN ('production','preview'));
-- One successful preview deployment that a preview rule received. States and
-- transitions are in src/preview-checks.ts. context holds the pull request
-- text for the run's prompt and is cleared when the run ends. result is set
-- once, when the run ends, and has the counts and earlier bugs of that commit.
CREATE TABLE IF NOT EXISTS lux_preview_checks (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  rule_id uuid NOT NULL REFERENCES lux_deployment_rules(id) ON DELETE CASCADE,
  repository text NOT NULL,
  deployment_id bigint NOT NULL,
  sha text NOT NULL,
  preview_origin text NOT NULL,
  pull_number integer,
  pull_title text,
  state text NOT NULL DEFAULT 'waiting'
    CHECK(state IN ('waiting','running','reporting','reported','skipped','superseded','failed')),
  reason text,
  run_id uuid,
  context jsonb,
  result jsonb,
  comment_id bigint,
  comment_url text,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK(state NOT IN ('running','reporting','reported') OR run_id IS NOT NULL),
  UNIQUE(rule_id,deployment_id)
);
CREATE INDEX IF NOT EXISTS lux_preview_checks_open ON lux_preview_checks(next_attempt_at)
  WHERE state IN ('waiting','running','reporting');
CREATE INDEX IF NOT EXISTS lux_preview_checks_owner ON lux_preview_checks(owner,created_at DESC);
CREATE INDEX IF NOT EXISTS lux_preview_checks_run ON lux_preview_checks(run_id);
INSERT INTO lux_migrations VALUES(84) ON CONFLICT DO NOTHING;
COMMIT;
