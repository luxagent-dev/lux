BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE UNIQUE INDEX IF NOT EXISTS lux_trace_source
ON lux_records(owner, (data->>'runId'), (data->'trace'->>'source'))
WHERE kind='evidence' AND data ? 'trace';
CREATE INDEX IF NOT EXISTS lux_trace_session
ON lux_records(owner, (data->>'runId'), (data->'trace'->>'sessionId'), sequence DESC)
WHERE kind='evidence' AND data ? 'trace';
CREATE TABLE IF NOT EXISTS lux_trace_secrets (
  owner text NOT NULL,
  run_id uuid NOT NULL,
  hash text NOT NULL,
  value text NOT NULL,
  PRIMARY KEY(owner,run_id,hash)
);
INSERT INTO lux_migrations VALUES(25) ON CONFLICT DO NOTHING;
COMMIT;
