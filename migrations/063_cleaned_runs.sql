BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The cron's retention checks used to revisit every expired run each minute.
-- A run whose expired data is all gone records evidenceSweptFor, the finish
-- time it was cleaned for. This index holds only the other runs, so those
-- checks read live and recent runs. A run that finishes again gets a new
-- finish time and returns to the index.
CREATE INDEX IF NOT EXISTS lux_runs_cleanup_pending ON lux_records(sequence)
  WHERE kind='run' AND data->>'evidenceSweptFor' IS DISTINCT FROM
    COALESCE(data->>'completedAt',data->>'updatedAt',data->>'createdAt');
-- The marker is bookkeeping, so it must not make clients reload.
DROP TRIGGER IF EXISTS lux_state_record_update ON lux_records;
CREATE TRIGGER lux_state_record_update AFTER UPDATE ON lux_records
  FOR EACH ROW WHEN (
    NEW.kind IN ('project','agent','finding') OR
    (NEW.kind='run' AND
      (NEW.data - ARRAY['vanillaCheckedAt','nativeLastReconciledAt','nativeReconciliationFailures','repairFeedbackCheckedAt','updatedAt','evidenceSweptFor'])
        IS DISTINCT FROM
      (OLD.data - ARRAY['vanillaCheckedAt','nativeLastReconciledAt','nativeReconciliationFailures','repairFeedbackCheckedAt','updatedAt','evidenceSweptFor']))
  ) EXECUTE FUNCTION lux_bump_state_revision();
INSERT INTO lux_migrations(version) VALUES(63) ON CONFLICT DO NOTHING;
COMMIT;
