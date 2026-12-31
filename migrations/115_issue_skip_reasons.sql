BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- Set only when company sign-in is what stopped automatic filing. Older skips
-- stay unknown.
ALTER TABLE lux_issue_deliveries ADD COLUMN skipped_for text CHECK(skipped_for='sso');
INSERT INTO lux_migrations VALUES(115);
COMMIT;
