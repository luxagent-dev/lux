BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_linear_connections (
  owner text PRIMARY KEY,
  workspace_id text NOT NULL,
  workspace_name text NOT NULL,
  access_box text NOT NULL,
  refresh_box text NOT NULL,
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS lux_linear_links (
  owner text NOT NULL,
  finding_id uuid NOT NULL,
  issue_id text NOT NULL,
  issue_identifier text NOT NULL,
  issue_url text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,finding_id)
);
INSERT INTO lux_migrations VALUES(8) ON CONFLICT DO NOTHING;
COMMIT;
