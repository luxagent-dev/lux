BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- Finished runs the background job leaves out until retry_at. An admin's
-- removal lasts forever, so it is 'infinity'.
CREATE TABLE lux_benchmark_skips (
  run_id uuid PRIMARY KEY,
  owner text NOT NULL,
  run_kind text NOT NULL DEFAULT 'run' CHECK(run_kind='run'),
  attempts integer NOT NULL DEFAULT 0,
  retry_at timestamptz NOT NULL,
  FOREIGN KEY(owner,run_kind,run_id) REFERENCES lux_records(owner,kind,id) ON UPDATE CASCADE ON DELETE CASCADE
);

-- When Lux last read the run's findings and costs. Checks and continuations can
-- add both after the run joins Benchmarks.
ALTER TABLE lux_benchmark_runs ADD COLUMN synced_at timestamptz NOT NULL DEFAULT now();
INSERT INTO lux_migrations VALUES(122);
COMMIT;
