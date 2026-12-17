BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- When Lux tried to email an invitation. Daily limits count only these rows,
-- so invitations shared as links never use up the email allowance. emailed_for
-- is the workspace owner at that time; a later transfer must not change it.
ALTER TABLE lux_workspace_invitations
  ADD COLUMN IF NOT EXISTS emailed_at timestamptz,
  ADD COLUMN IF NOT EXISTS emailed_for text;
CREATE INDEX IF NOT EXISTS lux_workspace_invitations_emailed ON lux_workspace_invitations(emailed_at) WHERE emailed_at IS NOT NULL;
INSERT INTO lux_migrations VALUES(81) ON CONFLICT DO NOTHING;
COMMIT;
