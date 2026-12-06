BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE lux_workspace_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner text NOT NULL REFERENCES lux_workspaces(owner),
  actor text NOT NULL,
  action text NOT NULL,
  resource_id text,
  outcome text NOT NULL CHECK (outcome IN ('succeeded','denied')),
  resources jsonb NOT NULL DEFAULT '[]',
  resource_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX lux_workspace_audit_owner ON lux_workspace_audit(owner,id);
CREATE INDEX lux_workspace_audit_actor ON lux_workspace_audit(owner,actor,id);
CREATE INDEX lux_workspace_audit_action ON lux_workspace_audit(owner,action,id);
CREATE INDEX lux_workspace_audit_retention ON lux_workspace_audit(created_at,id);
CREATE TABLE lux_workspace_audit_streams (
  owner text PRIMARY KEY REFERENCES lux_workspaces(owner),
  url_box text NOT NULL,
  secret_box text NOT NULL,
  revision uuid NOT NULL,
  cursor bigint NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  paused_at timestamptz,
  lease_id uuid,
  lease_until timestamptz,
  last_error text,
  delivered_at timestamptz
);
CREATE INDEX lux_workspace_audit_delivery ON lux_workspace_audit_streams(next_attempt_at) WHERE paused_at IS NULL;
INSERT INTO lux_migrations(version) VALUES(51);
COMMIT;
