BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- People outside the account who agreed to get confirmed bugs by email. Each
-- row is one confirmation email, so daily limits count rows. A confirmed
-- recipient also has a lux_webhooks row with the same id, which the shared
-- delivery queue sends to. Removed rows stay 30 days for the limits.
CREATE TABLE IF NOT EXISTS lux_alert_recipients (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  email text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  created_by text NOT NULL,
  emailed_for text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  confirmed_at timestamptz,
  unsubscribed_at timestamptz,
  removed_at timestamptz,
  CHECK(confirmed_at IS NULL OR unsubscribed_at IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS lux_alert_recipients_current ON lux_alert_recipients(owner,email) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS lux_alert_recipients_created ON lux_alert_recipients(created_at);
ALTER TABLE lux_webhooks DROP CONSTRAINT IF EXISTS lux_webhooks_kind_check;
ALTER TABLE lux_webhooks ADD CONSTRAINT lux_webhooks_kind_check
  CHECK(kind IN ('automation','github','slack','discord','email','recipient'));
DROP INDEX IF EXISTS lux_webhooks_owner_kind;
CREATE UNIQUE INDEX IF NOT EXISTS lux_webhooks_owner_single_kind ON lux_webhooks(owner,kind) WHERE kind<>'recipient';
CREATE INDEX IF NOT EXISTS lux_webhooks_owner ON lux_webhooks(owner);
INSERT INTO lux_migrations VALUES(83) ON CONFLICT DO NOTHING;
COMMIT;
