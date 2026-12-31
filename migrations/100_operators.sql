BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- People who can open /admin on hosted Lux. A person in LUX_OPERATOR_USER_IDS
-- without a row here is an owner. A row without a role was removed, so that
-- setting does not let them back in.
CREATE TABLE lux_operators (
  owner text PRIMARY KEY,
  role text CHECK (role IN ('owner','admin','viewer')),
  added_by text,
  added_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE lux_operator_audit (
  id bigserial PRIMARY KEY,
  owner text NOT NULL,
  actor text NOT NULL,
  reason text NOT NULL,
  previous_role text,
  new_role text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX lux_operator_audit_owner ON lux_operator_audit(owner,id);
-- An open dashboard shows or hides admin access after a change.
CREATE TRIGGER lux_operators_revision AFTER INSERT OR UPDATE OR DELETE ON lux_operators
  FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
INSERT INTO lux_migrations(version) VALUES(100);
COMMIT;
