BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- Unsettled fix requests. Dispatch reads these each tick to settle finished
-- checks, and deploys read them to start checks.
CREATE INDEX IF NOT EXISTS lux_findings_fix_request ON lux_records(owner,(data->>'projectId'),(data#>>'{fixRequest,requestedAt}'))
  WHERE kind='finding' AND data ? 'fixRequest' AND NOT (data->'fixRequest' ? 'settledAt');
INSERT INTO lux_migrations VALUES(75) ON CONFLICT DO NOTHING;
COMMIT;
