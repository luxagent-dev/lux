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
-- Queue records saved before this migration were personal manual starts.
-- They keep waiting under their owner's own authority. The 'legacy' revision
-- tells admission to accept the agent's current settings once, as the old
-- queue did.
WITH legacy AS (
  SELECT owner, id, data->'queuedStart' AS q, gen_random_uuid() AS admission
  FROM lux_records
  WHERE kind='agent' AND data ? 'queuedStart' AND owner NOT LIKE 'workspace:%'
), admitted AS (
  INSERT INTO lux_run_admissions(id,owner,agent_id,request,authority,agent_revision,reason,requested_at)
  SELECT admission, owner, id,
    jsonb_strip_nulls(jsonb_build_object(
      'source', q->'source',
      'paymentMethod', q->'paymentMethod',
      'providerKeyId', q->'providerKeyId',
      'providerKeyRevision', q->'providerKeyRevision')),
    jsonb_build_object('actor', owner, 'delegatedScopes',
      '["admin","billing","read","write","run","credentials","review","cleanup"]'::jsonb),
    'legacy',
    jsonb_strip_nulls(jsonb_build_object(
      'kind', 'scope',
      'runId', q->'waitingForRunId',
      'agentName', q->'waitingForAgentName')),
    COALESCE((q->>'requestedAt')::timestamptz, now())
  FROM legacy
  RETURNING owner, agent_id, id
)
-- The agent keeps showing the same waiting start, now with its request ID.
UPDATE lux_records r SET data=jsonb_set(r.data,'{queuedStart}',
  r.data->'queuedStart' || jsonb_build_object('id', a.id, 'reason', 'scope'))
FROM admitted a WHERE r.owner=a.owner AND r.kind='agent' AND r.id=a.agent_id;
UPDATE lux_records SET data=data-'queuedStart' WHERE kind='agent' AND data ? 'queuedStart' AND owner LIKE 'workspace:%';
INSERT INTO lux_migrations(version) VALUES(61);
COMMIT;
