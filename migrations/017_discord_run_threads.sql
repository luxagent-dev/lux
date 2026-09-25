BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
ALTER TABLE lux_webhooks ADD COLUMN IF NOT EXISTS discord_channel_id text;
ALTER TABLE lux_webhooks ADD COLUMN IF NOT EXISTS discord_guild_id text;
UPDATE lux_webhooks SET discord_channel_id=substring(channel_name FROM '^Channel ([0-9]{15,22})$'),
  discord_guild_id=substring(workspace_name FROM '^Server ([0-9]{15,22})$')
  WHERE kind='discord' AND oauth_managed AND discord_channel_id IS NULL;
CREATE TABLE IF NOT EXISTS lux_discord_run_threads (
  run_id uuid PRIMARY KEY,
  owner text NOT NULL,
  webhook_id uuid NOT NULL REFERENCES lux_webhooks(id) ON DELETE CASCADE,
  channel_id text,
  root_id text,
  thread_id text,
  running_sent boolean NOT NULL DEFAULT false,
  blocked_sent boolean NOT NULL DEFAULT false,
  final_sent boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','idle','failed')),
  version integer NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lux_discord_run_threads_due ON lux_discord_run_threads(next_attempt_at,created_at)
  WHERE status IN ('pending','sending');
INSERT INTO lux_migrations VALUES(17) ON CONFLICT DO NOTHING;
COMMIT;
