BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Reject kinds the app never writes. Provider cleanup stops at an unknown
-- resource kind, which would leave a paid resource running. NOT VALID checks
-- new writes without scanning or rejecting existing rows, so an unexpected old
-- value cannot block a release.
ALTER TABLE lux_finding_notifications ADD CONSTRAINT lux_finding_notifications_kind_check
  CHECK (kind IN ('assigned','updated','snooze_due')) NOT VALID;
ALTER TABLE lux_provider_resources ADD CONSTRAINT lux_provider_resources_kind_check
  CHECK (kind IN ('environment','agent','vault','file','interaction','browser','credential')) NOT VALID;
INSERT INTO lux_migrations VALUES(66) ON CONFLICT DO NOTHING;
COMMIT;
