BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_jira_creations (
  owner text NOT NULL,
  finding_id uuid NOT NULL,
  site_url text NOT NULL,
  project_key text NOT NULL,
  state text NOT NULL CHECK (state IN ('creating','uncertain')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner,finding_id)
);
INSERT INTO lux_migrations(version) VALUES(96) ON CONFLICT DO NOTHING;
COMMIT;
