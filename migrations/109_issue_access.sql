BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- Each opt-in is bound to a client and the route the administrator saw.
CREATE TABLE lux_issue_access (
  owner text NOT NULL,
  project_id uuid NOT NULL,
  access_id uuid NOT NULL,
  revision uuid NOT NULL,
  grant_id uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY(owner,project_id,access_id),
  FOREIGN KEY(owner,project_id) REFERENCES lux_issue_routes(owner,project_id) ON DELETE CASCADE
);

CREATE TABLE lux_issue_activity (
  owner text NOT NULL,
  project_id uuid NOT NULL,
  access_id text NOT NULL,
  operation text NOT NULL,
  outcome text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX lux_issue_activity_owner ON lux_issue_activity(owner,created_at);
INSERT INTO lux_migrations VALUES(109);
COMMIT;
