BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- Who connected GitHub. Connections made before this have no name, so they
-- must be made again before a private repository can be added with them.
ALTER TABLE lux_github_installations ADD COLUMN IF NOT EXISTS connected_by text;

-- The private repository a project reads. It has no foreign key to the GitHub
-- connection: a row must stay to say that access was lost.
CREATE TABLE IF NOT EXISTS lux_private_repositories (
  owner text NOT NULL,
  project_id uuid NOT NULL,
  installation_id bigint NOT NULL,
  repository_id bigint NOT NULL,
  repository_owner_id bigint NOT NULL,
  repository_name text NOT NULL,
  added_by text NOT NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  checked_at timestamptz NOT NULL DEFAULT now(),
  lost_at timestamptz,
  lost_reason text,
  PRIMARY KEY(owner,project_id),
  UNIQUE(owner,repository_id)
);
CREATE INDEX IF NOT EXISTS lux_private_repositories_installation
  ON lux_private_repositories(installation_id,repository_id);

-- Lines quoted from a private repository, encrypted. They are kept apart from
-- the finding so that they are deleted with the run's evidence and never leave
-- with an export, an alert or a report.
CREATE TABLE IF NOT EXISTS lux_private_code (
  owner text NOT NULL,
  finding_id uuid NOT NULL,
  run_id uuid NOT NULL,
  project_id uuid NOT NULL,
  value text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,finding_id)
);
CREATE INDEX IF NOT EXISTS lux_private_code_run ON lux_private_code(owner,run_id);

INSERT INTO lux_migrations(version) VALUES(102) ON CONFLICT DO NOTHING;
COMMIT;
