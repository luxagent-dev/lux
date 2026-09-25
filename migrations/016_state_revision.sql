BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_state_revisions (
  owner text PRIMARY KEY,
  revision bigint NOT NULL DEFAULT 0
);
CREATE OR REPLACE FUNCTION lux_bump_state_revision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE account text;
BEGIN
  account := COALESCE(NEW.owner, OLD.owner);
  INSERT INTO lux_state_revisions(owner,revision) VALUES(account,1)
  ON CONFLICT(owner) DO UPDATE SET revision=lux_state_revisions.revision+1;
  RETURN COALESCE(NEW, OLD);
END;
$$;
DROP TRIGGER IF EXISTS lux_state_record_insert ON lux_records;
CREATE TRIGGER lux_state_record_insert AFTER INSERT ON lux_records
  FOR EACH ROW WHEN (NEW.kind IN ('project','agent','run','finding'))
  EXECUTE FUNCTION lux_bump_state_revision();
DROP TRIGGER IF EXISTS lux_state_record_update ON lux_records;
CREATE TRIGGER lux_state_record_update AFTER UPDATE ON lux_records
  FOR EACH ROW WHEN (NEW.kind IN ('project','agent','run','finding'))
  EXECUTE FUNCTION lux_bump_state_revision();
DROP TRIGGER IF EXISTS lux_state_record_delete ON lux_records;
CREATE TRIGGER lux_state_record_delete AFTER DELETE ON lux_records
  FOR EACH ROW WHEN (OLD.kind IN ('project','agent','run','finding'))
  EXECUTE FUNCTION lux_bump_state_revision();
DROP TRIGGER IF EXISTS lux_state_secret ON lux_secrets;
CREATE TRIGGER lux_state_secret AFTER INSERT OR UPDATE OR DELETE ON lux_secrets
  FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
DROP TRIGGER IF EXISTS lux_state_key ON lux_openai_keys;
CREATE TRIGGER lux_state_key AFTER INSERT OR UPDATE OR DELETE ON lux_openai_keys
  FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
DROP TRIGGER IF EXISTS lux_state_usage ON lux_usage;
CREATE TRIGGER lux_state_usage AFTER INSERT OR UPDATE OR DELETE ON lux_usage
  FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
DROP TRIGGER IF EXISTS lux_state_reservation ON lux_reservations;
CREATE TRIGGER lux_state_reservation AFTER INSERT OR UPDATE OR DELETE ON lux_reservations
  FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
DROP TRIGGER IF EXISTS lux_state_job ON lux_jobs;
CREATE TRIGGER lux_state_job AFTER INSERT OR DELETE OR UPDATE OF state ON lux_jobs
  FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
DROP TRIGGER IF EXISTS lux_state_limit ON lux_limits;
CREATE TRIGGER lux_state_limit AFTER INSERT OR UPDATE OR DELETE ON lux_limits
  FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
DROP TRIGGER IF EXISTS lux_state_allowance ON lux_allowances;
CREATE TRIGGER lux_state_allowance AFTER INSERT OR UPDATE OR DELETE ON lux_allowances
  FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
INSERT INTO lux_migrations VALUES(16) ON CONFLICT DO NOTHING;
COMMIT;
