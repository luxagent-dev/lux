BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- Codes emailed to invited people, who enter one to make an account.
CREATE TABLE IF NOT EXISTS lux_local_activations (
  token_hash text PRIMARY KEY,
  invitation_hash text NOT NULL,
  email text NOT NULL,
  expires_at timestamptz NOT NULL
);

-- False for people who joined with a password before addresses were confirmed.
-- They keep their access. The mark lets the server owner review them.
ALTER TABLE lux_local_people ADD COLUMN IF NOT EXISTS email_verified boolean NOT NULL DEFAULT false;
UPDATE lux_local_people SET email_verified=true
WHERE sso_subject IS NOT NULL AND password_hash IS NULL AND NOT email_verified;

INSERT INTO lux_migrations VALUES(92) ON CONFLICT DO NOTHING;
COMMIT;
