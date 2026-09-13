BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_openai_keys (
  owner text PRIMARY KEY,
  value text,
  validated boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
INSERT INTO lux_migrations VALUES(3) ON CONFLICT DO NOTHING;
COMMIT;
