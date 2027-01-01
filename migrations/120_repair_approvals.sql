BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- One checked artifact per fix. Approval is personal and never a standing
-- grant. Public tracking remains in lux_outcome_publications.
CREATE TABLE lux_repair_approvals (
  owner text NOT NULL,
  run_kind text NOT NULL DEFAULT 'run' CHECK(run_kind='run'),
  run_id uuid NOT NULL,
  source_run_id uuid NOT NULL,
  artifact text,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '1 day',
  approver text,
  publisher_id bigint,
  request_hash text,
  decided_at timestamptz,
  lease uuid,
  lease_until timestamptz,
  used_at timestamptz,
  github_id bigint,
  pull_url text,
  PRIMARY KEY(owner,run_id),
  FOREIGN KEY(owner,run_kind,run_id) REFERENCES lux_records(owner,kind,id) ON DELETE CASCADE,
  FOREIGN KEY(owner,run_kind,source_run_id) REFERENCES lux_records(owner,kind,id) ON DELETE CASCADE,
  CHECK((used_at IS NULL)=(github_id IS NULL))
);
CREATE INDEX lux_repair_approvals_source ON lux_repair_approvals(owner,source_run_id);
INSERT INTO lux_migrations VALUES(120);
COMMIT;
