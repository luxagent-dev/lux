BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_saved_provider_keys (
  owner text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('openai','anthropic','google')),
  id text NOT NULL CHECK (id ~ '^[a-z][a-z0-9_-]{0,39}$' AND id <> 'default'),
  name text NOT NULL,
  value text,
  validated boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,provider,id)
);
CREATE TABLE IF NOT EXISTS lux_provider_key_defaults (
  owner text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('openai','anthropic','google')),
  key_id text NOT NULL,
  legacy_name text NOT NULL DEFAULT 'Default',
  PRIMARY KEY(owner,provider)
);
ALTER TABLE lux_openai_keys ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
ALTER TABLE lux_provider_keys ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
ALTER TABLE lux_saved_provider_keys ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
ALTER TABLE lux_provider_key_defaults ADD COLUMN IF NOT EXISTS legacy_name text NOT NULL DEFAULT 'Default';
DROP TRIGGER IF EXISTS lux_state_saved_provider_keys ON lux_saved_provider_keys;
CREATE TRIGGER lux_state_saved_provider_keys AFTER INSERT OR UPDATE OR DELETE ON lux_saved_provider_keys
  FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
DROP TRIGGER IF EXISTS lux_state_provider_key_defaults ON lux_provider_key_defaults;
CREATE TRIGGER lux_state_provider_key_defaults AFTER INSERT OR UPDATE OR DELETE ON lux_provider_key_defaults
  FOR EACH ROW EXECUTE FUNCTION lux_bump_state_revision();
INSERT INTO lux_migrations(version) VALUES(37) ON CONFLICT DO NOTHING;
COMMIT;
