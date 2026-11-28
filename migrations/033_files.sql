BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_files (
  owner text NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  name text NOT NULL,
  size integer NOT NULL CHECK(size BETWEEN 0 AND 1048576),
  sha256 text NOT NULL,
  value text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,id)
);
CREATE INDEX IF NOT EXISTS lux_files_project ON lux_files(owner,project_id);
INSERT INTO lux_migrations VALUES(33) ON CONFLICT DO NOTHING;
COMMIT;
