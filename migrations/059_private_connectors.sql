BEGIN;
CREATE TABLE lux_connectors (
 id uuid PRIMARY KEY,
 owner text NOT NULL REFERENCES lux_workspaces(owner),
 name text NOT NULL,
 origins text[] NOT NULL,
 image text NOT NULL,
 capacity integer NOT NULL CHECK(capacity BETWEEN 1 AND 5),
 token_hash text NOT NULL UNIQUE,
 installation_id uuid,
 lease_id uuid,
 heartbeat_at timestamptz,
 reported_image text,
 protocol text,
 revoked_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(owner,id)
);
ALTER TABLE lux_jobs ADD COLUMN connector_id uuid REFERENCES lux_connectors(id);
ALTER TABLE lux_jobs ADD COLUMN connector_machine_state text CHECK(connector_machine_state IN ('created','started','stopped','destroyed'));
ALTER TABLE lux_jobs ADD COLUMN connector_remove boolean NOT NULL DEFAULT false;
CREATE INDEX lux_connector_jobs ON lux_jobs(connector_id,state,created_at) WHERE connector_id IS NOT NULL AND state<>'retired';
CREATE TRIGGER lux_connectors_revision AFTER INSERT OR UPDATE OR DELETE ON lux_connectors FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
INSERT INTO lux_migrations(version) VALUES(59);
COMMIT;
