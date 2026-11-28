BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_evidence_maintenance (
  owner text PRIMARY KEY,
  attempted_at timestamptz NOT NULL DEFAULT now(),
  last_deleted_at timestamptz,
  attempted_objects bigint NOT NULL DEFAULT 0 CHECK (attempted_objects>=0),
  deleted_objects bigint NOT NULL DEFAULT 0 CHECK (deleted_objects>=0),
  failed_objects bigint NOT NULL DEFAULT 0 CHECK (failed_objects>=0)
);
INSERT INTO lux_migrations VALUES(31) ON CONFLICT DO NOTHING;
COMMIT;
