BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- A person cleared an unconfirmed request, so automatic filing must never send
-- this finding again. NOT VALID skips a scan: every older row has an older state.
ALTER TABLE lux_issue_deliveries DROP CONSTRAINT lux_issue_deliveries_state_check;
ALTER TABLE lux_issue_deliveries ADD CONSTRAINT lux_issue_deliveries_state_check
  CHECK(state IN ('pending','linked','skipped','failed','cleared')) NOT VALID;
INSERT INTO lux_migrations VALUES(116);
COMMIT;
