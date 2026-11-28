BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_discord_finding_threads (
  webhook_id uuid NOT NULL REFERENCES lux_webhooks(id) ON DELETE CASCADE,
  finding_id uuid NOT NULL,
  owner text NOT NULL,
  run_id uuid NOT NULL,
  root_id text,
  thread_id text,
  detail_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(webhook_id,finding_id),
  CHECK(thread_id IS NULL OR root_id IS NOT NULL),
  CHECK(detail_id IS NULL OR thread_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS lux_discord_finding_threads_run ON lux_discord_finding_threads(owner,run_id);
CREATE INDEX IF NOT EXISTS lux_discord_finding_threads_created ON lux_discord_finding_threads(created_at);
INSERT INTO lux_migrations VALUES(30) ON CONFLICT DO NOTHING;
COMMIT;
