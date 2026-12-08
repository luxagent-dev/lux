BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The single sign-on account a person on a self-hosted server signs in with:
-- the identity provider's issuer and its stable ID for the person. A person
-- signed in this way may have no password.
ALTER TABLE lux_local_people ADD COLUMN IF NOT EXISTS sso_issuer text CHECK (length(sso_issuer) <= 500);
ALTER TABLE lux_local_people ADD COLUMN IF NOT EXISTS sso_subject text CHECK (length(sso_subject) <= 255);
CREATE UNIQUE INDEX IF NOT EXISTS lux_local_people_sso ON lux_local_people(sso_issuer, sso_subject)
  WHERE removed_at IS NULL AND sso_subject IS NOT NULL;
INSERT INTO lux_migrations VALUES(79) ON CONFLICT DO NOTHING;
COMMIT;
