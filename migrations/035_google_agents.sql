BEGIN;
ALTER TABLE lux_provider_keys DROP CONSTRAINT IF EXISTS lux_provider_keys_provider_check;
ALTER TABLE lux_provider_keys ADD CONSTRAINT lux_provider_keys_provider_check CHECK(provider IN ('anthropic','google'));
CREATE TABLE IF NOT EXISTS lux_google_journal (
  owner text NOT NULL,
  id text NOT NULL,
  value text NOT NULL,
  revision integer NOT NULL,
  PRIMARY KEY(owner,id)
);
INSERT INTO lux_migrations(version) VALUES(35) ON CONFLICT DO NOTHING;
COMMIT;
