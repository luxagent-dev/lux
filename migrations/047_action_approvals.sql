BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));
-- An agent asks to take a sensitive action. The account owner approves or
-- denies it in the browser. Pending and expired are derived from expires_at.
CREATE TABLE lux_action_approvals (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  access_id text NOT NULL,
  access_name text NOT NULL,
  action text NOT NULL,
  request_hash text NOT NULL,
  facts jsonb NOT NULL,
  scope jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  decision text CHECK (decision IN ('approved','denied')),
  decided_at timestamptz,
  approver_email text,
  grant_id uuid,
  used_at timestamptz,
  CHECK ((decision IS NULL) = (decided_at IS NULL)),
  CHECK (used_at IS NULL OR decision = 'approved')
);
CREATE INDEX lux_action_approvals_request
  ON lux_action_approvals(owner, access_id, request_hash, created_at DESC);
CREATE INDEX lux_action_approvals_expiry ON lux_action_approvals(expires_at);
-- A standing approval lets one agent connection repeat one kind of action
-- within its scope until it ends or the owner revokes it.
CREATE TABLE lux_action_grants (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  access_id text NOT NULL,
  access_name text NOT NULL,
  action text NOT NULL,
  scope jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz
);
CREATE INDEX lux_action_grants_owner
  ON lux_action_grants(owner, access_id, action) WHERE revoked_at IS NULL;
-- Each approved action an agent takes. Hourly limits count these rows.
CREATE TABLE lux_action_uses (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  action text NOT NULL,
  used_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX lux_action_uses_recent ON lux_action_uses(owner, action, used_at);
INSERT INTO lux_migrations VALUES(47) ON CONFLICT DO NOTHING;
COMMIT;
