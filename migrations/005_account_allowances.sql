BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_allowances (
  owner text PRIMARY KEY,
  concurrent_runs integer NOT NULL DEFAULT 2 CHECK(concurrent_runs BETWEEN 1 AND 20),
  monthly_minutes integer NOT NULL DEFAULT 300 CHECK(monthly_minutes BETWEEN 1 AND 1000000)
);
-- Preserve existing operator grants and lower user-selected limits.
INSERT INTO lux_allowances(owner,concurrent_runs,monthly_minutes)
SELECT owner,GREATEST(2,concurrent_runs),GREATEST(300,monthly_minutes)
FROM lux_limits ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS lux_allowance_audit (
  id bigserial PRIMARY KEY,
  owner text NOT NULL,
  actor text NOT NULL,
  reason text NOT NULL,
  previous_value jsonb NOT NULL,
  new_value jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lux_allowance_audit_owner ON lux_allowance_audit(owner,id);
CREATE TABLE IF NOT EXISTS lux_reservations (
  attempt_id uuid PRIMARY KEY,
  run_id uuid NOT NULL,
  owner text NOT NULL,
  month date NOT NULL,
  reserved_minutes integer NOT NULL CHECK(reserved_minutes>0),
  charged_minutes integer CHECK(charged_minutes>=0),
  settled_at timestamptz,
  CHECK((settled_at IS NULL) = (charged_minutes IS NULL))
);
CREATE INDEX IF NOT EXISTS lux_reservations_owner_month ON lux_reservations(owner,month);
ALTER TABLE lux_jobs ADD COLUMN IF NOT EXISTS compute_stopped_at timestamptz;
-- Old usage has no reliable per-attempt end times. Retain it, never invent refunds.
INSERT INTO lux_migrations VALUES(5) ON CONFLICT DO NOTHING;
COMMIT;
