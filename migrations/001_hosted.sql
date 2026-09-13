BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_migrations (version integer PRIMARY KEY);
CREATE TABLE IF NOT EXISTS lux_records (
  owner text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('project','agent','run','event','evidence','finding','coverage','resource')),
  id uuid NOT NULL,
  data jsonb NOT NULL,
  sequence bigserial NOT NULL,
  PRIMARY KEY(owner,kind,id)
);
CREATE INDEX IF NOT EXISTS lux_records_run ON lux_records(owner,kind,(data->>'runId'));
CREATE TABLE IF NOT EXISTS lux_calls (
  owner text NOT NULL, run_id uuid NOT NULL, phase text NOT NULL, call_id text NOT NULL,
  state text NOT NULL, result text, PRIMARY KEY(owner,run_id,phase,call_id)
);
CREATE TABLE IF NOT EXISTS lux_secrets (
  owner text NOT NULL, project_id uuid NOT NULL, name text NOT NULL, value text NOT NULL,
  PRIMARY KEY(owner,project_id,name)
);
CREATE TABLE IF NOT EXISTS lux_jobs (
  run_id uuid PRIMARY KEY, owner text NOT NULL,
  token_hash text NOT NULL, token_box text NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','launching','active','retiring','retired','blocked')),
  machine_id text, attempt_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz, heartbeat_at timestamptz,
  expires_at timestamptz NOT NULL,
  error text
);
ALTER TABLE lux_jobs ADD COLUMN IF NOT EXISTS rpc_count integer NOT NULL DEFAULT 0;
ALTER TABLE lux_jobs ADD COLUMN IF NOT EXISTS rpc_window timestamptz NOT NULL DEFAULT now();
ALTER TABLE lux_jobs ADD COLUMN IF NOT EXISTS rpc_window_count integer NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS lux_commands (
  id uuid PRIMARY KEY, owner text NOT NULL, run_id uuid NOT NULL,
  command text NOT NULL, message text,
  state text NOT NULL DEFAULT 'pending', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS lux_sessions (
  session_id text PRIMARY KEY, run_id uuid NOT NULL, owner text NOT NULL
);
ALTER TABLE lux_sessions ADD COLUMN IF NOT EXISTS closed boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS lux_session_attempts (
  run_id uuid NOT NULL, attempt_id uuid NOT NULL, PRIMARY KEY(run_id,attempt_id)
);
CREATE TABLE IF NOT EXISTS lux_limits (
  owner text PRIMARY KEY,
  concurrent_runs integer NOT NULL DEFAULT 2 CHECK(concurrent_runs BETWEEN 1 AND 20),
  monthly_minutes integer NOT NULL DEFAULT 300 CHECK(monthly_minutes > 0)
);
CREATE TABLE IF NOT EXISTS lux_rpc (
  run_id uuid NOT NULL, request_id uuid NOT NULL, state text NOT NULL, response text,
  PRIMARY KEY(run_id,request_id)
);
CREATE TABLE IF NOT EXISTS lux_usage (
  owner text NOT NULL, month date NOT NULL, minutes integer NOT NULL DEFAULT 0,
  PRIMARY KEY(owner,month)
);
INSERT INTO lux_migrations VALUES(1) ON CONFLICT DO NOTHING;
COMMIT;
