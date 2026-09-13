BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_customer_tokens (
 id uuid PRIMARY KEY, owner text NOT NULL, name text NOT NULL,
 token_hash text UNIQUE NOT NULL, scopes text[] NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
 revoked_at timestamptz, last_used_at timestamptz
);
CREATE INDEX IF NOT EXISTS lux_customer_tokens_owner ON lux_customer_tokens(owner);
CREATE TABLE IF NOT EXISTS lux_customer_requests (
 owner text NOT NULL, request_key text NOT NULL, fingerprint text NOT NULL,
 status integer NOT NULL, response jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(owner,request_key)
);
CREATE TABLE IF NOT EXISTS lux_tests (
 id uuid PRIMARY KEY, owner text NOT NULL, project_id uuid NOT NULL,
 name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL, cleanup_requested_at timestamptz, cleanup_completed_at timestamptz,
 cleanup_attempted_at timestamptz,
 UNIQUE(owner,project_id)
);
INSERT INTO lux_migrations VALUES(2) ON CONFLICT DO NOTHING;
COMMIT;
