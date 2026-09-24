BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_model_usage (
  owner text NOT NULL,
  run_id uuid NOT NULL,
  attempt_id uuid,
  session_id text NOT NULL,
  turn_id text NOT NULL,
  phase text NOT NULL CHECK (phase IN ('explore','verify')),
  model text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending','estimated','unknown')),
  input_tokens bigint,
  cached_input_tokens bigint,
  output_tokens bigint,
  reasoning_tokens bigint,
  estimated_usd_micros bigint,
  price_version text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,session_id,turn_id),
  CHECK (input_tokens IS NULL OR input_tokens >= 0),
  CHECK (cached_input_tokens IS NULL OR cached_input_tokens >= 0),
  CHECK (output_tokens IS NULL OR output_tokens >= 0),
  CHECK (reasoning_tokens IS NULL OR reasoning_tokens >= 0),
  CHECK (estimated_usd_micros IS NULL OR estimated_usd_micros >= 0)
);
CREATE INDEX IF NOT EXISTS lux_model_usage_run ON lux_model_usage(owner,run_id);
ALTER TABLE lux_sessions ADD COLUMN IF NOT EXISTS attempt_id uuid;
ALTER TABLE lux_sessions ADD COLUMN IF NOT EXISTS phase text;
ALTER TABLE lux_reservations ADD COLUMN IF NOT EXISTS machine_id text;
ALTER TABLE lux_reservations ADD COLUMN IF NOT EXISTS machine_started_at timestamptz;
ALTER TABLE lux_reservations ADD COLUMN IF NOT EXISTS machine_stopped_at timestamptz;
ALTER TABLE lux_reservations ADD COLUMN IF NOT EXISTS worker_region text;
ALTER TABLE lux_reservations ADD COLUMN IF NOT EXISTS worker_app text;
ALTER TABLE lux_reservations ADD COLUMN IF NOT EXISTS worker_size text;
ALTER TABLE lux_reservations ADD COLUMN IF NOT EXISTS worker_price_version text;
ALTER TABLE lux_reservations ADD COLUMN IF NOT EXISTS worker_nanos_per_second bigint;
ALTER TABLE lux_reservations ADD COLUMN IF NOT EXISTS worker_estimated_usd_micros bigint;
CREATE TABLE IF NOT EXISTS lux_cost_reconciliations (
  owner text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('fly','openai')),
  period_start date NOT NULL,
  period_end date NOT NULL,
  scope text NOT NULL,
  actual_usd_micros bigint NOT NULL CHECK (actual_usd_micros >= 0),
  source text NOT NULL,
  actor text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,provider,period_start,period_end,scope),
  CHECK (period_end > period_start)
);
CREATE TABLE IF NOT EXISTS lux_cost_reconciliation_audit (
  id bigserial PRIMARY KEY,
  owner text NOT NULL,
  provider text NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  scope text NOT NULL,
  previous_value jsonb,
  new_value jsonb NOT NULL,
  actor text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO lux_migrations VALUES(10) ON CONFLICT DO NOTHING;
COMMIT;
