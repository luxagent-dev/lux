BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_jira_connections (
  owner text PRIMARY KEY,
  site_url text NOT NULL,
  email text NOT NULL,
  token_box text NOT NULL,
  project_key text NOT NULL,
  project_name text NOT NULL,
  issue_type_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS lux_jira_links (
  owner text NOT NULL,
  finding_id uuid NOT NULL,
  issue_key text NOT NULL,
  issue_url text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,finding_id)
);
INSERT INTO lux_migrations VALUES(44) ON CONFLICT DO NOTHING;
COMMIT;
