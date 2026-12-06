BEGIN;
CREATE TABLE lux_run_admissions (
 id uuid NOT NULL UNIQUE,
 sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
 owner text NOT NULL,
 agent_id uuid NOT NULL,
 record_kind text GENERATED ALWAYS AS ('agent'::text) STORED,
 request jsonb NOT NULL,
 authority jsonb NOT NULL,
 agent_revision text NOT NULL,
 reason jsonb NOT NULL,
 requested_at timestamptz NOT NULL DEFAULT now(),
 next_attempt_at timestamptz NOT NULL DEFAULT now(),
 last_attempt_at timestamptz,
 failures integer NOT NULL DEFAULT 0 CHECK(failures BETWEEN 0 AND 5),
 PRIMARY KEY(owner,agent_id),
 FOREIGN KEY(owner,record_kind,agent_id) REFERENCES lux_records(owner,kind,id) ON DELETE CASCADE
);
CREATE INDEX lux_run_admissions_due ON lux_run_admissions(next_attempt_at,last_attempt_at,sequence);
-- Old queue records did not retain the requester's authority. Reconfirmation
-- is required rather than silently substituting a company's automation actor.
UPDATE lux_records SET data=(data-'queuedStart') || '{"queuedStartError":"Request this start again to confirm its current permissions."}' WHERE kind='agent' AND data ? 'queuedStart';
INSERT INTO lux_migrations(version) VALUES(61);
COMMIT;
