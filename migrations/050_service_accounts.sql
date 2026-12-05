BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE lux_workspace_service_accounts (
  id uuid PRIMARY KEY,
  owner text NOT NULL REFERENCES lux_workspaces(owner),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  role text NOT NULL CHECK (role IN ('admin','operator','viewer','billing')),
  purpose text CHECK (purpose IN ('automation')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE(owner,purpose),
  UNIQUE(owner,id)
);
CREATE INDEX lux_workspace_service_owner ON lux_workspace_service_accounts(owner,created_at,id);
ALTER TABLE lux_customer_tokens ADD COLUMN service_account_id uuid;
ALTER TABLE lux_customer_tokens ADD COLUMN issuance_key text;
ALTER TABLE lux_customer_tokens ADD COLUMN issuance_fingerprint text;
CREATE UNIQUE INDEX lux_token_issuance ON lux_customer_tokens(owner,issuance_key) WHERE issuance_key IS NOT NULL;
ALTER TABLE lux_customer_tokens ADD CONSTRAINT lux_token_service_owner FOREIGN KEY(owner,service_account_id) REFERENCES lux_workspace_service_accounts(owner,id);
CREATE INDEX lux_token_service ON lux_customer_tokens(owner,service_account_id) WHERE revoked_at IS NULL;
INSERT INTO lux_workspace_service_accounts(id,owner,name,role,purpose,created_by)
 SELECT gen_random_uuid(),owner,'Scheduled automation','operator','automation',owner_actor FROM lux_workspaces;
INSERT INTO lux_migrations(version) VALUES(50);
COMMIT;
