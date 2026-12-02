BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_finding_views (
  owner text NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL,
  query jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,user_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS lux_finding_view_names ON lux_finding_views(owner,user_id,lower(name));
INSERT INTO lux_migrations VALUES(40) ON CONFLICT DO NOTHING;
COMMIT;
