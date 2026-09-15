BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_webhooks (
  id uuid PRIMARY KEY,
  owner text NOT NULL UNIQUE,
  kind text NOT NULL CHECK(kind IN ('automation','github','slack','discord')),
  target_box text NOT NULL,
  secret_box text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_delivery_at timestamptz,
  last_delivery_status text CHECK(last_delivery_status IN ('retrying','delivered','failed')),
  last_error text
);
CREATE TABLE IF NOT EXISTS lux_webhook_deliveries (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  webhook_id uuid NOT NULL REFERENCES lux_webhooks(id) ON DELETE CASCADE,
  finding_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','sending','delivered','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  response_status integer,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  UNIQUE(webhook_id,finding_id)
);
CREATE INDEX IF NOT EXISTS lux_webhook_deliveries_due
  ON lux_webhook_deliveries(next_attempt_at,created_at)
  WHERE status IN ('pending','sending');
INSERT INTO lux_migrations VALUES(6) ON CONFLICT DO NOTHING;
COMMIT;
