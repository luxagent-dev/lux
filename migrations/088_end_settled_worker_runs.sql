BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Runs on the retired worker machines stay blocked after their worker is
-- removed, so a person can review cleanup in the tested app. When Lux already
-- confirmed every cleanup step, there is nothing to review: end the run, so it
-- stops counting as active and its evidence follows the retention policy.
-- New runs no longer use these workers, so this applies once.
-- Keep in step with evaluateRunCleanup in src/run-cleanup.ts.
WITH settled AS (
  SELECT r.owner, r.id
  FROM lux_records r
  JOIN lux_jobs j ON j.run_id = r.id AND j.owner = r.owner AND j.state = 'retired'
  WHERE r.kind = 'run'
    AND r.data->>'state' = 'blocked'
    AND r.data->>'completedAt' IS NULL
    AND r.data->>'cleanupUnconfirmedAt' IS NULL
    AND r.data->>'sessionCreating' IS DISTINCT FROM 'true'
    AND r.data->>'uncertainWrite' IS DISTINCT FROM 'true'
    AND (r.data->'apiVault' IS NULL OR r.data#>>'{apiVault,state}' = 'deleted')
    -- Every session the run names is recorded, and every recorded one closed.
    AND NOT EXISTS (
      SELECT 1 FROM (
        SELECT r.data->>'sessionId' AS id
        UNION ALL SELECT r.data->>'explorerSessionId'
        UNION ALL SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(r.data->'verifierSessionIds') = 'array'
            THEN r.data->'verifierSessionIds' ELSE '[]'::jsonb END)
      ) named
      WHERE named.id IS NOT NULL AND named.id <> ''
        AND NOT EXISTS (SELECT 1 FROM lux_sessions s WHERE s.run_id = r.id AND s.session_id = named.id)
    )
    AND NOT EXISTS (SELECT 1 FROM lux_sessions s WHERE s.run_id = r.id AND NOT s.closed)
    AND NOT EXISTS (
      SELECT 1 FROM lux_records x
      WHERE x.owner = r.owner AND x.kind = 'resource' AND x.data->>'runId' = r.id::text
        AND x.data->>'state' IS DISTINCT FROM 'complete'
    )
    -- A run whose data is being deleted is left to that process.
    AND NOT EXISTS (SELECT 1 FROM lux_run_data_deletions d WHERE d.run_id = r.id)
), stamp AS (
  SELECT to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
), ended AS (
  UPDATE lux_records r
  SET data = r.data || jsonb_build_object('completedAt', stamp.at, 'updatedAt', stamp.at)
  FROM settled, stamp
  WHERE r.owner = settled.owner AND r.kind = 'run' AND r.id = settled.id
  RETURNING r.owner, r.id, stamp.at
), events AS (
  SELECT owner, id AS run_id, at, gen_random_uuid() AS id FROM ended
)
INSERT INTO lux_records(owner, kind, id, data)
SELECT owner, 'event', id, jsonb_build_object(
  'id', id, 'runId', run_id::text, 'createdAt', at,
  'message', 'Run ended: its worker was removed and Lux confirmed all cleanup.')
FROM events;
INSERT INTO lux_migrations(version) VALUES(88) ON CONFLICT DO NOTHING;
COMMIT;
