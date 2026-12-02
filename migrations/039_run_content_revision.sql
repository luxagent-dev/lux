BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
DROP TRIGGER IF EXISTS lux_state_record_update ON lux_records;
CREATE TRIGGER lux_state_record_update AFTER UPDATE ON lux_records
  FOR EACH ROW WHEN (
    NEW.kind IN ('project','agent','finding') OR
    (NEW.kind='run' AND
      (NEW.data - ARRAY['vanillaCheckedAt','nativeLastReconciledAt','nativeReconciliationFailures','repairFeedbackCheckedAt','updatedAt'])
        IS DISTINCT FROM
      (OLD.data - ARRAY['vanillaCheckedAt','nativeLastReconciledAt','nativeReconciliationFailures','repairFeedbackCheckedAt','updatedAt']))
  ) EXECUTE FUNCTION lux_bump_state_revision();
INSERT INTO lux_migrations(version) VALUES(39) ON CONFLICT DO NOTHING;
COMMIT;
