BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
ALTER TABLE lux_workspace_members DROP CONSTRAINT lux_workspace_members_role_check;
ALTER TABLE lux_workspace_members ADD CONSTRAINT lux_workspace_members_role_check CHECK (role IN ('admin','operator','viewer','billing'));
ALTER TABLE lux_workspace_invitations ADD COLUMN role text NOT NULL DEFAULT 'admin' CHECK (role IN ('admin','operator','viewer','billing'));
INSERT INTO lux_migrations(version) VALUES(49);
COMMIT;
