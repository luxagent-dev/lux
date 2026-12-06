BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE lux_workspaces (
  owner text PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  owner_actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE TABLE lux_workspace_members (
  id uuid PRIMARY KEY,
  owner text NOT NULL REFERENCES lux_workspaces(owner),
  actor text NOT NULL,
  email text,
  role text NOT NULL CHECK (role IN ('admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE(owner,actor)
);
CREATE INDEX lux_workspace_actor ON lux_workspace_members(actor,owner) WHERE revoked_at IS NULL;
CREATE TABLE lux_workspace_invitations (
  id uuid PRIMARY KEY,
  owner text NOT NULL REFERENCES lux_workspaces(owner),
  email text NOT NULL,
  token_hash text UNIQUE NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  accepted_by text,
  accepted_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX lux_workspace_invitations_owner ON lux_workspace_invitations(owner,created_at DESC);
INSERT INTO lux_migrations(version) VALUES(51);
COMMIT;
