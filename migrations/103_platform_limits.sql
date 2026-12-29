BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Limits that every account shares, changed in /admin. A value that is NULL
-- follows the server setting, or the default without one. lux_usage keeps what
-- the platform used under the same owner, and lux_allowance_audit the changes.
CREATE TABLE lux_platform_limits (
  owner text PRIMARY KEY CHECK (owner='__platform__'),
  concurrent_runs integer CHECK (concurrent_runs BETWEEN 1 AND 100),
  monthly_cents integer CHECK (monthly_cents BETWEEN 1 AND 100000000),
  daily_credit_cents integer CHECK (daily_credit_cents BETWEEN 1 AND 10000000)
);
-- Lux runs agents with these providers now. Old Fly.io bills stay.
ALTER TABLE lux_cost_reconciliations
  DROP CONSTRAINT lux_cost_reconciliations_provider_check,
  ADD CONSTRAINT lux_cost_reconciliations_provider_check
    CHECK (provider IN ('fly','openai','anthropic','google'));
INSERT INTO lux_migrations(version) VALUES(103);
COMMIT;
