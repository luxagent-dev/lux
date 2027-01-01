BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- Runs that a platform admin counts as benchmarks. A cost belongs to its run, so
-- several pull requests never count it twice. A missing cost is not zero. The
-- record stays when the run's own data goes, without a way back to the account.
CREATE TABLE lux_benchmark_runs (
  run_id uuid PRIMARY KEY,
  owner text,
  run_kind text NOT NULL DEFAULT 'run' CHECK(run_kind='run'),
  repository text NOT NULL CHECK(repository ~ '^[a-z0-9-]+/[a-z0-9_.-]+$'),
  language text,
  effort text,
  usd_micros bigint CHECK(usd_micros>=0),
  check_usd_micros bigint CHECK(check_usd_micros>=0),
  marked_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(owner,run_kind,run_id) REFERENCES lux_records(owner,kind,id) ON DELETE SET NULL(owner)
);

-- What a person decided about each bug. The title is the public pull request's,
-- never the finding's. Its state stays in lux_outcome_pulls, which Lux refreshes.
CREATE TABLE lux_benchmark_results (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id uuid REFERENCES lux_benchmark_runs ON DELETE CASCADE,
  finding_id uuid,
  result text NOT NULL CHECK(result IN ('confirmed','false_positive','unchecked')),
  pull_id bigint UNIQUE REFERENCES lux_outcome_pulls ON DELETE CASCADE,
  title text,
  fix_model text,
  fix_effort text,
  author text,
  UNIQUE(run_id,finding_id),
  CHECK(run_id IS NOT NULL OR pull_id IS NOT NULL),
  CHECK((pull_id IS NULL)=(title IS NULL) AND (pull_id IS NULL)=(author IS NULL)),
  CHECK(result<>'false_positive' OR pull_id IS NULL)
);
INSERT INTO lux_migrations VALUES(118);
COMMIT;
