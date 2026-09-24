BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
CREATE TABLE IF NOT EXISTS lux_finding_team_members (
  owner text NOT NULL,
  user_id text NOT NULL,
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','member')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,user_id),
  UNIQUE(user_id,owner)
);
CREATE INDEX IF NOT EXISTS lux_finding_team_user ON lux_finding_team_members(user_id);
CREATE TABLE IF NOT EXISTS lux_finding_workspaces (
  owner text PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS lux_finding_team_invites (
  owner text NOT NULL,
  id uuid NOT NULL,
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','member')),
  token_hash text NOT NULL UNIQUE,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_user_id text,
  cancelled_at timestamptz,
  PRIMARY KEY(owner,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS lux_finding_pending_invite ON lux_finding_team_invites(owner,email) WHERE accepted_at IS NULL AND cancelled_at IS NULL;
CREATE TABLE IF NOT EXISTS lux_finding_workflows (
  owner text PRIMARY KEY,
  states jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS lux_finding_activity (
  owner text NOT NULL,
  id uuid NOT NULL,
  finding_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  kind text NOT NULL,
  from_value jsonb,
  to_value jsonb,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,id)
);
CREATE INDEX IF NOT EXISTS lux_finding_activity_finding ON lux_finding_activity(owner,finding_id,created_at DESC);
CREATE TABLE IF NOT EXISTS lux_finding_notifications (
  owner text NOT NULL,
  id uuid NOT NULL,
  recipient_user_id text NOT NULL,
  finding_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  PRIMARY KEY(owner,id)
);
CREATE INDEX IF NOT EXISTS lux_finding_notifications_inbox ON lux_finding_notifications(recipient_user_id,created_at DESC);
UPDATE lux_records SET data=data || '{"priority":"normal","queueState":"triage"}'::jsonb
WHERE kind='finding' AND (NOT (data ? 'priority') OR NOT (data ? 'queueState'));
CREATE INDEX IF NOT EXISTS lux_findings_queue ON lux_records(owner,(data->>'queueState'),(data->>'priority'),(data->>'assigneeId'),sequence DESC) WHERE kind='finding';
INSERT INTO lux_migrations VALUES(11) ON CONFLICT DO NOTHING;
COMMIT;
