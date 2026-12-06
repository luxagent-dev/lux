BEGIN;
-- Short-lived results of Clerk identity checks, shared by every instance.
-- A directory event raises the person's generation; a check computed under an
-- older generation is never used, even if it is written late.
CREATE TABLE lux_workspace_identity_generations (
 owner text NOT NULL REFERENCES lux_workspaces(owner),
 actor text NOT NULL,
 generation bigint NOT NULL,
 PRIMARY KEY(owner,actor)
);
CREATE TABLE lux_workspace_identity_checks (
 owner text NOT NULL REFERENCES lux_workspaces(owner),
 actor text NOT NULL,
 session_id text NOT NULL,
 kind text NOT NULL CHECK (kind IN ('sso','directory')),
 revision text NOT NULL,
 generation bigint NOT NULL,
 value text NOT NULL,
 checked_until timestamptz NOT NULL,
 PRIMARY KEY(owner,actor,session_id,kind)
);
CREATE INDEX lux_workspace_identity_checks_expiry ON lux_workspace_identity_checks(checked_until);
INSERT INTO lux_migrations(version) VALUES(62);
COMMIT;
