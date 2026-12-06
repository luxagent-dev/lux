BEGIN;
CREATE TABLE lux_workspace_policies (
 owner text PRIMARY KEY REFERENCES lux_workspaces(owner),
 policy jsonb NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER lux_workspace_policy_revision AFTER INSERT OR UPDATE OR DELETE ON lux_workspace_policies FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
INSERT INTO lux_migrations(version) VALUES(57);
COMMIT;
