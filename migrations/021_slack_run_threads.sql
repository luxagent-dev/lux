BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
ALTER TABLE lux_webhooks ADD COLUMN IF NOT EXISTS slack_token_box text;
CREATE TABLE IF NOT EXISTS lux_slack_run_threads (
  run_id uuid PRIMARY KEY,
  owner text NOT NULL,
  webhook_id uuid NOT NULL REFERENCES lux_webhooks(id) ON DELETE CASCADE,
  root_ts text,
  root_attempted boolean NOT NULL DEFAULT false,
  running_sent boolean NOT NULL DEFAULT false,
  blocked_sent boolean NOT NULL DEFAULT false,
  blocked_attempted boolean NOT NULL DEFAULT false,
  final_sent boolean NOT NULL DEFAULT false,
  final_attempted boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','idle','failed')),
  version integer NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lux_slack_run_threads_due ON lux_slack_run_threads(next_attempt_at,created_at)
  WHERE status IN ('pending','sending');
INSERT INTO lux_migrations VALUES(21) ON CONFLICT DO NOTHING;
COMMIT;
