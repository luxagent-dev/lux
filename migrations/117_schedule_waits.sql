BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- One observation per scheduled agent, independent of run and payment history.
CREATE TABLE lux_schedule_waits (
  owner text NOT NULL,
  agent_id uuid NOT NULL,
  record_kind text GENERATED ALWAYS AS ('agent'::text) STORED,
  company text GENERATED ALWAYS AS (CASE WHEN owner LIKE 'workspace:%' THEN owner END) STORED,
  due_at bigint NOT NULL,
  observed_since bigint NOT NULL,
  checked_at bigint NOT NULL,
  -- When the workspace last had a schedule checked. Empty until it has a turn.
  turn_at bigint,
  -- When Lux last let a time of this agent pass. Operators see it for an hour.
  missed_at bigint,
  PRIMARY KEY(owner,agent_id),
  FOREIGN KEY(owner,record_kind,agent_id) REFERENCES lux_records(owner,kind,id) ON DELETE CASCADE,
  FOREIGN KEY(company) REFERENCES lux_workspaces(owner) ON DELETE CASCADE,
  CHECK (observed_since <= checked_at)
);

INSERT INTO lux_migrations(version) VALUES(117);
COMMIT;
