BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The minute health check looks for recent runs that Lux could not finish.
-- Without this partial index it reads every run ever created. Keep the
-- condition equal to RUN_PROBLEM_SQL in src/run-problems.ts.
CREATE INDEX IF NOT EXISTS lux_runs_problem ON lux_records((data->>'completedAt'))
  WHERE kind='run' AND (data->>'stopReason' IN ('Hosted agent setup failed','API token setup failed','Agent session failed','Invalid agent report','No progress for 30 minutes','Browser startup exceeded three minutes','Cost usage is unavailable','Worker heartbeat expired. Cleanup is pending.') OR (data->>'state'='failed' AND data->>'stopReason' IS NULL));
INSERT INTO lux_migrations VALUES(89) ON CONFLICT DO NOTHING;
COMMIT;
