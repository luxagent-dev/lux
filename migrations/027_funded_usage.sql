BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_funded_sessions (
  id text PRIMARY KEY,
  owner text NOT NULL,
  run_id uuid NOT NULL,
  attempt text NOT NULL,
  value text NOT NULL,
  UNIQUE(owner,run_id,attempt)
);
CREATE TABLE IF NOT EXISTS lux_funded_requests (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  run_id uuid NOT NULL,
  session_id text NOT NULL REFERENCES lux_funded_sessions(id),
  ceiling_micros bigint NOT NULL CHECK (ceiling_micros > 0),
  actual_micros bigint CHECK (actual_micros >= 0),
  state text NOT NULL CHECK (state IN ('pending','settled')),
  response_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lux_funded_requests_run ON lux_funded_requests(owner,run_id);
ALTER TABLE lux_prepaid_purchases ADD COLUMN IF NOT EXISTS deduct_fees boolean NOT NULL DEFAULT false;
ALTER TABLE lux_prepaid_purchases ADD COLUMN IF NOT EXISTS credited_cents integer;
ALTER TABLE lux_prepaid_accounts ADD COLUMN IF NOT EXISTS payment_blocked boolean NOT NULL DEFAULT false;
INSERT INTO lux_migrations VALUES(27) ON CONFLICT DO NOTHING;
COMMIT;
