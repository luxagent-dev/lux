BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('lux-schema-migration',0));

ALTER TABLE lux_run_attribution ADD COLUMN control_sha text CHECK(control_sha ~ '^[a-f0-9]{40}$');

-- Run and finding facts stay with their source. A missing cost is not zero.
CREATE VIEW lux_outcome_runs AS
SELECT r.owner,r.id AS run_id,r.data->>'state' AS state,r.data->>'createdAt' AS created_at,
  r.data->>'completedAt' AS completed_at,r.data->>'model' AS model,
  a.control_sha,r.data->>'execution' AS execution,r.data->>'discoveryVersion' AS discovery_version,r.data->>'agentReportVersion' AS report_version,
  r.data#>>'{billing,modelPrice,version}' AS price_version,
  CASE WHEN r.data ? 'repair' THEN 'repair' WHEN r.data ? 'fixCheck' OR r.data ? 'nativeCheck' THEN 'verification'
       WHEN r.data ? 'pullRequest' THEN 'preview' ELSE 'investigation' END AS purpose,
  r.data#>>'{repair,revision}' AS repair_revision,
  r.data#>>'{repairResult,number}' AS published_number,
  costs.model_usd_micros,costs.incomplete,
  w.worker_usd_micros
FROM lux_records r
LEFT JOIN lux_run_attribution a ON a.owner=r.owner AND a.run_id=r.id
LEFT JOIN (SELECT owner,run_id,sum(worker_estimated_usd_micros) AS worker_usd_micros
  FROM lux_reservations GROUP BY owner,run_id) w ON w.owner=r.owner AND w.run_id=r.id
LEFT JOIN LATERAL (
  SELECT sum(greatest(session_cost,turn_cost)) AS model_usd_micros,
    bool_or(missing AND session_cost IS NULL) AS incomplete
  FROM (
    SELECT max(estimated_usd_micros) FILTER (WHERE turn_id='__session__') AS session_cost,
      sum(estimated_usd_micros) FILTER (WHERE turn_id<>'__session__') AS turn_cost,
      bool_or(state<>'estimated') AS missing
    FROM lux_model_usage u WHERE u.owner=r.owner AND u.run_id=r.id GROUP BY session_id
  ) sessions
) costs ON true
WHERE r.kind='run'
  AND NOT EXISTS (SELECT FROM lux_openai_keys k WHERE k.owner=r.owner AND k.deleted_at IS NOT NULL)
  AND NOT EXISTS (SELECT FROM lux_run_data_deletions d WHERE d.owner=r.owner AND d.run_id=r.id);

CREATE VIEW lux_outcome_findings AS
SELECT r.owner,r.run_id,f.id AS finding_id,f.data->>'status' AS status,
  -- Keep resolution and verification time in step with src/fix-check.ts.
  CASE WHEN f.data->>'status' NOT IN ('confirmed','suspected') THEN f.data->>'resolution'
    WHEN c.status IS NULL THEN 'open'
    WHEN (SELECT max(COALESCE(o.data->>'observedAt',o.data->>'verifiedAt',o.data->>'createdAt') COLLATE "C")
        FROM lux_records o WHERE o.owner=f.owner AND o.kind='finding'
          AND (o.id=f.id OR o.data->>'duplicateOf'=f.id::text)
          AND o.data->>'status' IN ('confirmed','suspected','duplicate')) > c.checked_at THEN 'still_failing'
    ELSE c.status END AS resolution,
  COALESCE(c.verified_at,f.data->>'verifiedAt') AS verified_at
FROM lux_outcome_runs r JOIN lux_records f ON f.owner=r.owner AND f.kind='finding'
  AND f.data->>'runId'=r.run_id::text
LEFT JOIN LATERAL (
  -- A later passing check changes resolution but keeps the last reproduction.
  SELECT status,checked_at,max(checked_at) FILTER (WHERE status='still_failing') OVER () AS verified_at
  FROM (
    SELECT x.data#>>'{fixResult,status}' AS status,x.data->>'createdAt' COLLATE "C" AS created_at,
      COALESCE(x.data#>>'{fixResult,observedAt}',x.data->>'updatedAt',x.data->>'createdAt') COLLATE "C" AS checked_at
    FROM lux_records x WHERE x.owner=f.owner AND x.kind='run'
      AND COALESCE(x.data->'nativeCheck'->>'findingId',x.data->'fixCheck'->>'findingId') IN (
        SELECT o.id::text FROM lux_records o WHERE o.owner=f.owner AND o.kind='finding'
          AND (o.id::text=COALESCE(f.data->>'duplicateOf',f.id::text)
            OR o.data->>'duplicateOf'=COALESCE(f.data->>'duplicateOf',f.id::text)))
      AND x.data->>'state'='completed' AND x.data->>'uncertainWrite' IS DISTINCT FROM 'true'
      AND jsonb_typeof(x.data->'fixResult')='object'
  ) checks ORDER BY checked_at DESC,created_at DESC,status COLLATE "C" DESC LIMIT 1
) c ON f.data->>'status' IN ('confirmed','suspected','duplicate');

-- The external catalog has a reserved scope and never participates in a
-- workspace join. Its references are historical claims, not foreign keys.
CREATE TABLE lux_outcome_pulls (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner text NOT NULL,
  repository text NOT NULL CHECK(repository ~ '^[a-z0-9-]+/[a-z0-9_.-]+$'),
  number integer NOT NULL CHECK(number>0),
  github_id bigint CHECK(github_id>0),
  context text NOT NULL CHECK(context IN ('organic','demo','pilot','unknown')),
  discovery text NOT NULL CHECK(discovery IN ('lux','other','unknown')),
  fix text NOT NULL CHECK(fix IN ('lux','claude-code','claude-coauthor','other','unknown')),
  evidence text,
  external_finding uuid,external_investigation uuid,external_repair uuid,
  CHECK(owner='__public_catalog__' OR (external_finding IS NULL AND external_investigation IS NULL AND external_repair IS NULL AND evidence IS NULL)),
  state text CHECK(state IN ('open','closed','merged')),
  opened_at timestamptz,updated_at timestamptz,closed_at timestamptz,merged_at timestamptz,
  head_sha text,merge_sha text,
  due_at timestamptz NOT NULL DEFAULT now(),
  checked_at timestamptz,attempts integer NOT NULL DEFAULT 0,
  lease uuid,notified_at timestamptz,urgent boolean NOT NULL DEFAULT false,
  timeline_cursor text,history_checked_at timestamptz,
  current_repository text CHECK(current_repository ~ '^[a-z0-9-]+/[a-z0-9_.-]+$'),
  redirect_id bigint CHECK(redirect_id>0),
  pull_etag text,timeline_etag text,page integer NOT NULL DEFAULT 1,
  history_due boolean NOT NULL DEFAULT false,
  UNIQUE(owner,repository,number),UNIQUE(owner,github_id),UNIQUE(owner,id)
);
CREATE INDEX lux_outcome_due ON lux_outcome_pulls(due_at,id);
CREATE INDEX lux_outcome_urgent ON lux_outcome_pulls(due_at,id) WHERE urgent;
CREATE INDEX lux_outcome_wake ON lux_outcome_pulls(due_at,id) WHERE urgent OR attempts>0 OR lease IS NOT NULL;
CREATE INDEX lux_outcome_notification ON lux_outcome_pulls(github_id,number);

CREATE TABLE lux_outcome_publications (
  owner text NOT NULL,pull_id bigint NOT NULL,
  run_kind text GENERATED ALWAYS AS ('run') STORED,
  finding_kind text GENERATED ALWAYS AS ('finding') STORED,
  run_id uuid NOT NULL, finding_id uuid NOT NULL, discovery_run_id uuid NOT NULL,
  revision integer NOT NULL,commit_sha text NOT NULL,published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,run_id),
  FOREIGN KEY(owner,pull_id) REFERENCES lux_outcome_pulls(owner,id) ON DELETE CASCADE,
  FOREIGN KEY(owner,run_kind,run_id) REFERENCES lux_records(owner,kind,id) ON DELETE CASCADE,
  FOREIGN KEY(owner,run_kind,discovery_run_id) REFERENCES lux_records(owner,kind,id) ON DELETE CASCADE,
  FOREIGN KEY(owner,finding_kind,finding_id) REFERENCES lux_records(owner,kind,id) ON DELETE CASCADE
);
CREATE INDEX lux_outcome_discovery ON lux_outcome_publications(owner,discovery_run_id);
CREATE INDEX lux_outcome_finding ON lux_outcome_publications(owner,finding_id);
CREATE INDEX lux_outcome_revisions ON lux_outcome_publications(owner,pull_id);

CREATE FUNCTION lux_remove_unused_pull() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM lux_outcome_pulls p WHERE p.owner=OLD.owner AND p.id=OLD.pull_id
    AND NOT EXISTS (SELECT FROM lux_outcome_publications l WHERE l.owner=p.owner AND l.pull_id=p.id);
  RETURN NULL;
END $$;
CREATE TRIGGER lux_remove_unused_pull AFTER DELETE ON lux_outcome_publications
FOR EACH ROW EXECUTE FUNCTION lux_remove_unused_pull();

CREATE TABLE lux_outcome_decisions (
  pull_id bigint NOT NULL REFERENCES lux_outcome_pulls ON DELETE CASCADE,
  evidence text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('closed','reopened','merged','committed','head_ref_force_pushed',
    'approved','changes_requested','commented','dismissed','correction','rejection','revert')),
  occurred_at timestamptz,revision text,closed_at timestamptz,
  reason text NOT NULL DEFAULT 'unknown' CHECK(reason IN ('unknown','diagnosis','implementation',
    'tests','scope','other','duplicate','already-fixed','by-design','not-reproduced','policy','quality')),
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(pull_id,evidence,kind)
);

-- Reopening invalidates a rejection for the previous close. An annotation
-- cannot establish a merge or turn a closed pull into a revert.
CREATE VIEW lux_outcome_current AS
SELECT p.owner,p.id,p.github_id,p.number,coalesce(p.current_repository,p.repository) AS repository,p.context,p.discovery,p.fix,
  p.updated_at,p.closed_at,p.merged_at,p.head_sha,p.merge_sha,
  CASE WHEN p.merged_at IS NOT NULL AND EXISTS (
    SELECT FROM lux_outcome_decisions d WHERE d.pull_id=p.id AND d.kind='revert'
     AND d.occurred_at>=p.merged_at AND d.revision IS NOT NULL) THEN 'reverted'
    WHEN p.state='closed' AND rejection.reason IS NOT NULL THEN 'rejected'
    WHEN p.state='open' AND EXISTS (
      SELECT FROM lux_outcome_decisions d WHERE d.pull_id=p.id AND d.kind='reopened') THEN 'reopened'
    ELSE coalesce(p.state,'unknown') END AS outcome,
  coalesce(rejection.reason,'unknown') AS reason
FROM lux_outcome_pulls p LEFT JOIN LATERAL (
  SELECT d.reason FROM lux_outcome_decisions d WHERE d.pull_id=p.id AND d.kind='rejection'
    AND p.state='closed' AND p.merged_at IS NULL AND d.closed_at=p.closed_at
    ORDER BY d.occurred_at DESC,d.evidence LIMIT 1
) rejection ON true;

CREATE TABLE lux_outcome_budget (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  window_start timestamptz NOT NULL DEFAULT now(),requests integer NOT NULL DEFAULT 0,
  resume_at timestamptz NOT NULL DEFAULT now(),
  graph_remaining integer,graph_reset_at timestamptz,
  last_error text CHECK(last_error IN ('connection','rate_limit','request'))
);
INSERT INTO lux_outcome_budget DEFAULT VALUES;
-- Read on demand, never count the whole queue on a cron tick.
CREATE VIEW lux_outcome_backlog AS
SELECT q.*,b.window_start,b.requests AS anonymous_requests,b.resume_at,
  b.graph_remaining,b.graph_reset_at,b.last_error
FROM lux_outcome_budget b CROSS JOIN (
  SELECT count(*) AS tracked,count(*) FILTER(WHERE due_at<=now()) AS due,
    count(*) FILTER(WHERE due_at<=now() AND urgent) AS urgent_due,
    count(*) FILTER(WHERE attempts>0) AS retrying,
    count(*) FILTER(WHERE checked_at IS NULL) AS unchecked,
    now()-min(due_at) FILTER(WHERE due_at<=now()) AS oldest_wait,
    min(checked_at) AS oldest_check
  FROM lux_outcome_pulls
) q;
INSERT INTO lux_migrations(version) VALUES(107);
COMMIT;
