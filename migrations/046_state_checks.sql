BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Reject state names the app never writes, so cleanup cannot miss a row with a
-- mistyped state. NOT VALID checks new writes without scanning or rejecting
-- existing rows, so an unexpected old value cannot block a release.
ALTER TABLE lux_calls ADD CONSTRAINT lux_calls_state_check
  CHECK (state IN ('started','done')) NOT VALID;
ALTER TABLE lux_rpc ADD CONSTRAINT lux_rpc_state_check
  CHECK (state IN ('started','done','rejected')) NOT VALID;
ALTER TABLE lux_commands ADD CONSTRAINT lux_commands_state_check
  CHECK (state IN ('pending','sending','started','done','uncertain')) NOT VALID;
INSERT INTO lux_migrations VALUES(46) ON CONFLICT DO NOTHING;
COMMIT;
