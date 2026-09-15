BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_agent_connections (
 id uuid PRIMARY KEY, owner text NOT NULL, name text NOT NULL,
 client_hash text NOT NULL, redirect_uri text NOT NULL, resource text NOT NULL,
 scopes text[] NOT NULL, consent_hash text UNIQUE NOT NULL,
 code_used boolean NOT NULL DEFAULT false, code_hash text UNIQUE, challenge text NOT NULL, code_expires_at timestamptz NOT NULL,
 access_hash text UNIQUE, access_expires_at timestamptz,
 refresh_hash text UNIQUE,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
 revoked_at timestamptz, last_used_at timestamptz
);
CREATE INDEX IF NOT EXISTS lux_agent_connections_owner ON lux_agent_connections(owner);
CREATE INDEX IF NOT EXISTS lux_agent_connections_expiry ON lux_agent_connections(expires_at);
INSERT INTO lux_migrations VALUES(4) ON CONFLICT DO NOTHING;
COMMIT;
