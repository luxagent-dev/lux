BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
ALTER TABLE lux_agent_connections ADD COLUMN IF NOT EXISTS device_name text;
ALTER TABLE lux_agent_connections ADD COLUMN IF NOT EXISTS mcp_verified_at timestamptz;
CREATE TABLE IF NOT EXISTS lux_connection_requests (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  device_name text NOT NULL CHECK (length(device_name) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
  connection_id uuid REFERENCES lux_agent_connections(id) ON DELETE CASCADE,
  verified_at timestamptz
);
CREATE INDEX IF NOT EXISTS lux_connection_requests_owner ON lux_connection_requests(owner, expires_at);
CREATE INDEX IF NOT EXISTS lux_connection_requests_expiry ON lux_connection_requests(expires_at);
INSERT INTO lux_migrations(version) VALUES(49) ON CONFLICT DO NOTHING;
COMMIT;
