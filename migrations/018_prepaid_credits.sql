BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_prepaid_accounts (
  owner text PRIMARY KEY,
  stripe_customer_id text UNIQUE,
  metronome_customer_id uuid UNIQUE,
  metronome_contract_id uuid UNIQUE,
  available_usd_micros bigint NOT NULL DEFAULT 0 CHECK (available_usd_micros >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS lux_prepaid_purchases (
  id uuid PRIMARY KEY,
  owner text NOT NULL REFERENCES lux_prepaid_accounts(owner),
  amount_cents integer NOT NULL CHECK (amount_cents >= 2000),
  stripe_checkout_session_id text UNIQUE,
  metronome_commit_id uuid UNIQUE,
  state text NOT NULL CHECK (state IN ('pending','paid','failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS lux_prepaid_reservations (
  run_id uuid PRIMARY KEY,
  owner text NOT NULL REFERENCES lux_prepaid_accounts(owner),
  reserved_usd_micros bigint NOT NULL CHECK (reserved_usd_micros > 0),
  charged_usd_micros bigint,
  uncovered_usd_micros bigint NOT NULL DEFAULT 0 CHECK (uncovered_usd_micros >= 0),
  metering_unknown boolean NOT NULL DEFAULT false,
  settled_at timestamptz,
  CHECK ((charged_usd_micros IS NULL) = (settled_at IS NULL))
);
CREATE INDEX IF NOT EXISTS lux_prepaid_reservations_owner ON lux_prepaid_reservations(owner);
CREATE TABLE IF NOT EXISTS lux_metronome_usage_events (
  transaction_id uuid PRIMARY KEY,
  owner text NOT NULL REFERENCES lux_prepaid_accounts(owner),
  run_id uuid NOT NULL,
  session_id text NOT NULL UNIQUE,
  event jsonb NOT NULL,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lux_metronome_usage_pending ON lux_metronome_usage_events(created_at)
  WHERE delivered_at IS NULL;
INSERT INTO lux_migrations VALUES(18) ON CONFLICT DO NOTHING;
COMMIT;
