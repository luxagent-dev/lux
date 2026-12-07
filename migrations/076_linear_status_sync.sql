BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- The scopes a Linear connection granted. Status sync needs write; connections
-- made before sync have no value and must reconnect.
ALTER TABLE lux_linear_connections ADD COLUMN IF NOT EXISTS scope text;
-- The linked issue's last known workflow state, shown on the finding page.
ALTER TABLE lux_linear_links ADD COLUMN IF NOT EXISTS issue_state_name text;
ALTER TABLE lux_linear_links ADD COLUMN IF NOT EXISTS issue_state_type text;
-- Linear webhooks name the issue, not the finding.
CREATE INDEX IF NOT EXISTS lux_linear_links_issue ON lux_linear_links(issue_id);
INSERT INTO lux_migrations VALUES(76) ON CONFLICT DO NOTHING;
COMMIT;
