BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
DROP TRIGGER IF EXISTS lux_state_launch_defaults ON lux_launch_defaults;
CREATE TRIGGER lux_state_launch_defaults AFTER INSERT OR UPDATE OR DELETE ON lux_launch_defaults
  FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
INSERT INTO lux_migrations(version) VALUES(36) ON CONFLICT DO NOTHING;
COMMIT;
