BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_linear_project_defaults (
  owner text NOT NULL,
  project_id uuid NOT NULL,
  workspace_id text NOT NULL,
  team_id uuid NOT NULL,
  team_name text NOT NULL,
  PRIMARY KEY(owner,project_id)
);
-- A committed intent precedes the external mutation. An uncertain attempt may
-- only reconcile an existing issue; it must not blindly create another one.
CREATE TABLE IF NOT EXISTS lux_linear_creations (
  owner text NOT NULL,
  finding_id uuid NOT NULL,
  workspace_id text NOT NULL,
  team_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('creating','uncertain','linked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,finding_id)
);
INSERT INTO lux_migrations VALUES(42) ON CONFLICT DO NOTHING;
COMMIT;
