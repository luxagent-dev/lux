BEGIN;
CREATE TABLE IF NOT EXISTS lux_provider_keys (
  owner text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('anthropic')),
  value text,
  validated boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner,provider)
);
CREATE TABLE IF NOT EXISTS lux_provider_resources (
  owner text NOT NULL,
  run_id uuid NOT NULL,
  attempt_id text NOT NULL,
  kind text NOT NULL,
  resource_id text NOT NULL,
  closed boolean NOT NULL DEFAULT false,
  PRIMARY KEY(owner,run_id,resource_id)
);
INSERT INTO lux_migrations(version) VALUES(34) ON CONFLICT DO NOTHING;
COMMIT;
