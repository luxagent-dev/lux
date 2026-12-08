BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- People who sign in to a self-hosted server with its own accounts. The owner
-- comes from the server settings and has no row. Everyone else joins through a
-- workspace invitation. sign_in_revision changes whenever a person's sign-in
-- changes, which ends their sessions.
CREATE TABLE IF NOT EXISTS lux_local_people (
  id uuid PRIMARY KEY,
  email text NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 320),
  password_hash text,
  sign_in_revision uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS lux_local_people_email ON lux_local_people(email) WHERE removed_at IS NULL;
-- A one-time link the server owner makes so a person can choose a new password.
CREATE TABLE IF NOT EXISTS lux_local_password_resets (
  id uuid PRIMARY KEY,
  person_id uuid NOT NULL REFERENCES lux_local_people(id),
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE INDEX IF NOT EXISTS lux_local_password_resets_person ON lux_local_password_resets(person_id);
INSERT INTO lux_migrations VALUES(78) ON CONFLICT DO NOTHING;
COMMIT;
