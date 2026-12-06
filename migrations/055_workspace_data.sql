BEGIN;
CREATE TABLE lux_workspace_data_controls (
 owner text PRIMARY KEY REFERENCES lux_workspaces(owner),
 settings jsonb NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER lux_workspace_data_revision AFTER INSERT OR UPDATE OR DELETE ON lux_workspace_data_controls FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
CREATE TABLE lux_run_data_deletions (
 id uuid PRIMARY KEY,
 sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
 owner text NOT NULL REFERENCES lux_workspaces(owner),
 run_id uuid NOT NULL,
 requested_by text NOT NULL,
 reason text,
 state text NOT NULL CHECK(state IN ('stopping','deleting','blocked','complete')),
 phase text NOT NULL DEFAULT 'artifacts' CHECK(phase IN ('artifacts','provider','records')),
 record_step integer NOT NULL DEFAULT 0,
 artifacts_deleted integer NOT NULL DEFAULT 0,
 session_ids text[] NOT NULL DEFAULT '{}',
 provider_confirmed text[] NOT NULL DEFAULT '{}',
 provider_total integer NOT NULL DEFAULT 0,
 records_deleted integer NOT NULL DEFAULT 0,
 attempts integer NOT NULL DEFAULT 0,
 next_attempt_at timestamptz NOT NULL DEFAULT now(),
 lease_id uuid,
 lease_until timestamptz,
 last_error text,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 deletion_started_at timestamptz,
 completed_at timestamptz,
 UNIQUE(owner,run_id)
);
CREATE INDEX lux_run_data_deletions_due ON lux_run_data_deletions(next_attempt_at,sequence) WHERE state IN ('stopping','deleting');
INSERT INTO lux_migrations(version) VALUES(55);
COMMIT;
