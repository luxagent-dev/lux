BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

-- Reconnecting must not silently delegate an old rule to a new credential.
ALTER TABLE lux_linear_connections ADD COLUMN routing_id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE lux_jira_connections ADD COLUMN routing_id uuid NOT NULL DEFAULT gen_random_uuid();

CREATE TABLE lux_issue_routes (
  owner text NOT NULL,
  kind text NOT NULL DEFAULT 'project' CHECK(kind='project'),
  project_id uuid NOT NULL,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  actor text NOT NULL,
  selected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  tracker text NOT NULL CHECK(tracker IN ('lux','linear','jira','github')),
  destination text NOT NULL,
  label text NOT NULL,
  connection text NOT NULL,
  mode text NOT NULL CHECK(mode IN ('manual','high','all')),
  PRIMARY KEY(owner,project_id),
  FOREIGN KEY(owner,kind,project_id) REFERENCES lux_records(owner,kind,id) ON DELETE CASCADE,
  CHECK(mode='manual' OR tracker IN ('linear','jira'))
);

CREATE TABLE lux_issue_deliveries (
  owner text NOT NULL,
  kind text NOT NULL DEFAULT 'finding' CHECK(kind='finding'),
  finding_id uuid NOT NULL,
  project_id uuid NOT NULL,
  revision uuid NOT NULL,
  due timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','linked','skipped','failed')),
  PRIMARY KEY(owner,finding_id),
  FOREIGN KEY(owner,kind,finding_id) REFERENCES lux_records(owner,kind,id) ON DELETE CASCADE
);
CREATE INDEX lux_issue_pending ON lux_issue_deliveries(due) WHERE state='pending';

-- Only new confirmations enter the queue. Never scan old records on save,
-- replay a reopened duplicate or move pending work to a different destination.
CREATE FUNCTION lux_queue_issue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.data->>'status' IS DISTINCT FROM 'candidate' THEN RETURN NEW; END IF;
  INSERT INTO lux_issue_deliveries(owner,finding_id,project_id,revision)
    SELECT owner,NEW.id,project_id,revision FROM lux_issue_routes
    WHERE owner=NEW.owner AND project_id::text=NEW.data->>'projectId'
      AND (mode='all' OR (mode='high' AND NEW.data->>'severity' IN ('high','critical')))
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER lux_confirmed_issue AFTER INSERT OR UPDATE OF data ON lux_records
  FOR EACH ROW WHEN (NEW.kind='finding' AND NEW.data->>'status'='confirmed'
      AND NEW.data->>'duplicateOf' IS NULL AND NEW.data->>'regressionOf' IS NULL)
  EXECUTE FUNCTION lux_queue_issue();

-- Hosted bug reports keep their original status after a second check.
-- Queue only a new, completed reproduction for a report created under this rule.
CREATE FUNCTION lux_queue_reproduced_issue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.data->>'state'='completed' THEN RETURN NEW; END IF;
  INSERT INTO lux_issue_deliveries(owner,finding_id,project_id,revision)
    SELECT r.owner,f.id,r.project_id,r.revision
    FROM lux_records f JOIN lux_issue_routes r ON r.owner=f.owner AND r.project_id::text=f.data->>'projectId'
    WHERE f.owner=NEW.owner AND f.kind='finding'
      AND f.id::text=COALESCE(NEW.data#>>'{nativeCheck,findingId}',NEW.data#>>'{fixCheck,findingId}')
      AND f.data->>'status'='suspected' AND f.data->>'duplicateOf' IS NULL AND f.data->>'regressionOf' IS NULL
      AND NEW.data->>'createdAt'<=f.data->>'verificationAutoAttemptedAt'
      AND f.data->>'createdAt'>=to_char(r.selected_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      AND (r.mode='all' OR (r.mode='high' AND f.data->>'severity' IN ('high','critical')))
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER lux_reproduced_issue AFTER INSERT OR UPDATE OF data ON lux_records
  FOR EACH ROW WHEN (NEW.kind='run' AND NEW.data->>'state'='completed'
      AND NEW.data->>'uncertainWrite' IS DISTINCT FROM 'true' AND NEW.data#>>'{fixResult,status}'='still_failing')
  EXECUTE FUNCTION lux_queue_reproduced_issue();

INSERT INTO lux_migrations VALUES(108);
COMMIT;
