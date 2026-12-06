BEGIN;
CREATE TABLE lux_run_attribution (
 owner text NOT NULL,
 run_id uuid NOT NULL,
 project_id text NOT NULL,
 project_name text NOT NULL,
 facts jsonb NOT NULL,
 PRIMARY KEY(owner,run_id)
);
CREATE INDEX lux_run_attribution_project ON lux_run_attribution(owner,project_id);
INSERT INTO lux_run_attribution(owner,run_id,project_id,project_name,facts)
 SELECT owner,id,COALESCE(data#>>'{snapshot,project,id}','unattributed'),COALESCE(data#>>'{snapshot,project,name}','Deleted project'),
 jsonb_strip_nulls(jsonb_build_object('id',id,'createdAt',data->'createdAt','source',data->'source','model',data->'model','execution',data->'execution','billing',data->'billing','vanillaStartedAt',data->'vanillaStartedAt','completedAt',data->'completedAt','hasNativeSession',COALESCE(data ? 'sessionId' OR data ? 'explorerSessionId' OR jsonb_array_length(COALESCE(data->'verifierSessionIds','[]'))>0,false),'fixCheck',CASE WHEN data ? 'fixCheck' THEN '{}'::jsonb END,'snapshot',jsonb_build_object('agent',jsonb_build_object('mode',data#>'{snapshot,agent,mode}'),'project',jsonb_build_object('id',data#>'{snapshot,project,id}','name',data#>'{snapshot,project,name}'))))
 FROM lux_records WHERE kind='run';
CREATE TABLE lux_project_limits (
 owner text NOT NULL,
 project_id text NOT NULL,
 monthly_minutes integer CHECK(monthly_minutes BETWEEN 0 AND 1000000),
 concurrent_runs integer CHECK(concurrent_runs BETWEEN 0 AND 20),
 threshold_cents integer CHECK(threshold_cents BETWEEN 1 AND 100000000),
 alerted_month date,
 checked_at timestamptz,
 PRIMARY KEY(owner,project_id)
);
CREATE TABLE lux_workspace_billing (
 owner text PRIMARY KEY REFERENCES lux_workspaces(owner),
 profile jsonb NOT NULL DEFAULT '{"companyName":"","email":"","purchaseOrder":""}',
 stripe_customer_id text UNIQUE,
 change_reason text,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER lux_project_limits_revision AFTER INSERT OR UPDATE OR DELETE ON lux_project_limits FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
CREATE TRIGGER lux_workspace_billing_revision AFTER INSERT OR UPDATE OR DELETE ON lux_workspace_billing FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
INSERT INTO lux_migrations(version) VALUES(57);
COMMIT;
