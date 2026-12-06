BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The Agents list reads each agent's latest runs to show results and group
-- agents by status. Without this index each lookup scans the account's runs.
CREATE INDEX IF NOT EXISTS lux_runs_agent ON lux_records(owner,(data->>'agentId'),sequence DESC) WHERE kind='run';
INSERT INTO lux_migrations VALUES(48) ON CONFLICT DO NOTHING;
COMMIT;
