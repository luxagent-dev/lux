BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Some Discord card controls refer to an earlier command by its request ID:
-- a schedule review reads the form it reviews, and a run search reads its
-- query for the next page. Rows belong to one channel connection and expire
-- after a day.
CREATE TABLE IF NOT EXISTS lux_discord_commands (
  webhook_id uuid NOT NULL REFERENCES lux_webhooks(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (length(id) BETWEEN 1 AND 40),
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (webhook_id, id)
);
CREATE INDEX IF NOT EXISTS lux_discord_commands_created ON lux_discord_commands(created_at);
INSERT INTO lux_migrations VALUES(77) ON CONFLICT DO NOTHING;
COMMIT;
