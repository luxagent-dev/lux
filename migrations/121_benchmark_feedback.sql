BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- What GitHub says about pull requests linked to a benchmark. One row tracks the
-- import of one pull request. Its schedule is its own, so an unchanged ETag or
-- cursor of the outcome refresh can't hide feedback.
CREATE TABLE lux_benchmark_feedback_pulls (
  pull_id bigint PRIMARY KEY REFERENCES lux_outcome_pulls ON DELETE CASCADE,
  due_at timestamptz NOT NULL DEFAULT now(),
  lease uuid,
  attempts integer NOT NULL DEFAULT 0,
  last_error text CHECK(last_error IN ('connection','rate_limit','request')),
  pass integer NOT NULL DEFAULT 0,
  stage text NOT NULL DEFAULT 'pull' CHECK(stage IN ('pull','comment','review','inline')),
  page integer NOT NULL DEFAULT 1 CHECK(page>0),
  -- A renamed repository keeps its ID. A new one under the old name doesn't.
  repository_id bigint CHECK(repository_id>0),
  closed boolean NOT NULL DEFAULT false,
  reading_updated_at timestamptz,
  saved_updated_at timestamptz,
  completed_at timestamptz,
  unavailable_at timestamptz
);
CREATE INDEX lux_benchmark_feedback_due ON lux_benchmark_feedback_pulls(due_at,pull_id);

-- Untrusted text, for platform admins only. A new edit replaces the old text, and
-- a deletion on GitHub removes it. Nothing here decides a verdict or a count.
CREATE TABLE lux_benchmark_feedback (
  pull_id bigint NOT NULL REFERENCES lux_benchmark_feedback_pulls ON DELETE CASCADE,
  kind text NOT NULL CHECK(kind IN ('comment','review','inline')),
  github_id bigint NOT NULL CHECK(github_id>0),
  created_at timestamptz NOT NULL,
  edited_at timestamptz,
  body text,
  author text,
  account_type text,
  app text,
  association text,
  -- GitHub marks bots. Nothing it returns proves that a person wrote the text, so
  -- only an admin's decision can say human, and an import keeps that decision.
  origin text NOT NULL CHECK(origin IN ('human','automated','unknown')),
  review_state text,
  commit_sha text,
  review_id bigint,
  reply_to bigint,
  path text,
  -- The line in commit_sha, on the old side of the diff for LEFT.
  line integer,
  side text CHECK(side IN ('LEFT','RIGHT')),
  pass integer NOT NULL,
  missed integer NOT NULL DEFAULT 0,
  deleted_at timestamptz,
  PRIMARY KEY(pull_id,kind,github_id),
  CHECK((deleted_at IS NULL)=(body IS NOT NULL))
);

-- A link made from now on queues its pull request. Earlier links wait for
-- scripts/benchmark-feedback.ts --queue.
CREATE FUNCTION lux_queue_benchmark_feedback() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO lux_benchmark_feedback_pulls(pull_id) VALUES(NEW.pull_id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER lux_queue_benchmark_feedback_added AFTER INSERT ON lux_benchmark_results
  FOR EACH ROW WHEN (NEW.pull_id IS NOT NULL) EXECUTE FUNCTION lux_queue_benchmark_feedback();
CREATE TRIGGER lux_queue_benchmark_feedback_linked AFTER UPDATE OF pull_id ON lux_benchmark_results
  FOR EACH ROW WHEN (NEW.pull_id IS NOT NULL AND NEW.pull_id IS DISTINCT FROM OLD.pull_id)
  EXECUTE FUNCTION lux_queue_benchmark_feedback();

INSERT INTO lux_migrations VALUES(121);
COMMIT;
