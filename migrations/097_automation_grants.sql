BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Older selections have no trustworthy grantor. They need an authorized save.
CREATE TABLE lux_automation_grants (
  owner text NOT NULL,
  agent_id uuid NOT NULL,
  record_kind text GENERATED ALWAYS AS ('agent'::text) STORED,
  service_account_id uuid NOT NULL,
  actor text NOT NULL,
  access_kind text CHECK (access_kind IN ('token','oauth')),
  access_id uuid,
  CHECK ((access_kind IS NULL) = (access_id IS NULL)),
  PRIMARY KEY(owner,agent_id),
  FOREIGN KEY(owner,record_kind,agent_id) REFERENCES lux_records(owner,kind,id) ON DELETE CASCADE,
  FOREIGN KEY(owner,service_account_id) REFERENCES lux_workspace_service_accounts(owner,id) ON DELETE CASCADE
);
INSERT INTO lux_migrations(version) VALUES(97);
COMMIT;
