BEGIN;
CREATE TABLE lux_workspace_sso (
 owner text PRIMARY KEY REFERENCES lux_workspaces(owner),
 organization_id text NOT NULL UNIQUE,
 connection_id text NOT NULL UNIQUE,
 required_since timestamptz,
 revision uuid NOT NULL,
 change_reason text,
 updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO lux_migrations(version) VALUES(55);
COMMIT;
