BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_evidence_sweeps (
  owner text NOT NULL,
  run_id uuid NOT NULL,
  cursor text,
  attempted_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY(owner,run_id)
);
INSERT INTO lux_migrations(version) VALUES(41) ON CONFLICT DO NOTHING;
COMMIT;
