BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The account that owns a run can let Lux support read that one run until
-- expires_at. Allowing it again replaces the earlier end time.
CREATE TABLE IF NOT EXISTS lux_support_access (
  owner text NOT NULL,
  run_id uuid NOT NULL,
  granted_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY(owner,run_id)
);
CREATE INDEX IF NOT EXISTS lux_support_access_open ON lux_support_access(expires_at) WHERE revoked_at IS NULL;
-- One row for each time support opened part of a run. The owner can list them.
CREATE TABLE IF NOT EXISTS lux_support_reads (
  id bigserial PRIMARY KEY,
  owner text NOT NULL,
  run_id uuid NOT NULL,
  operator text NOT NULL,
  view text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lux_support_reads_run ON lux_support_reads(owner,run_id,id);
INSERT INTO lux_migrations VALUES(90) ON CONFLICT DO NOTHING;
COMMIT;
