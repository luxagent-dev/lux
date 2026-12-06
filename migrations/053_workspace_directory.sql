BEGIN;
CREATE TABLE lux_workspace_directory (
 owner text PRIMARY KEY REFERENCES lux_workspace_sso(owner),
 enabled boolean NOT NULL DEFAULT false,
 roles jsonb NOT NULL,
 revision uuid NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE lux_workspace_directory_events (
 owner text NOT NULL REFERENCES lux_workspaces(owner),
 event_id text NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(owner,event_id)
);
CREATE INDEX lux_workspace_directory_events_retention ON lux_workspace_directory_events(received_at);
ALTER TABLE lux_workspace_members ADD COLUMN directory_managed boolean NOT NULL DEFAULT false;
INSERT INTO lux_migrations(version) VALUES(53);
COMMIT;
