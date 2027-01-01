-- Optional, installed once by the database administrator. Keep outside public,
-- where the application and reporting roles receive blanket grants.
BEGIN;
CREATE SCHEMA lux_benchmarks;
REVOKE ALL ON SCHEMA lux_benchmarks FROM PUBLIC;

CREATE TABLE lux_benchmarks.runs (
  owner text NOT NULL,
  run_id uuid PRIMARY KEY,
  kind text GENERATED ALWAYS AS ('run'::text) STORED,
  FOREIGN KEY(owner,kind,run_id) REFERENCES lux_records(owner,kind,id) ON DELETE CASCADE,
  UNIQUE(owner,run_id),
  training_allowed boolean NOT NULL DEFAULT false CHECK (NOT training_allowed),
  marked_by name NOT NULL DEFAULT session_user,
  marked_at timestamptz NOT NULL DEFAULT now(),
  source uuid NOT NULL,
  versions jsonb NOT NULL,
  facts jsonb NOT NULL,
  refreshed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE lux_benchmarks.checks (
  owner text NOT NULL,
  run_id uuid NOT NULL,
  check_id uuid PRIMARY KEY,
  kind text GENERATED ALWAYS AS ('run'::text) STORED,
  FOREIGN KEY(owner,run_id) REFERENCES lux_benchmarks.runs(owner,run_id) ON DELETE CASCADE,
  FOREIGN KEY(owner,kind,check_id) REFERENCES lux_records(owner,kind,id) ON DELETE CASCADE,
  facts jsonb NOT NULL
);

-- Keep corrections and observations as separate, attributable events.
CREATE TABLE lux_benchmarks.observations (
  owner text NOT NULL,
  run_id uuid NOT NULL,
  FOREIGN KEY(owner,run_id) REFERENCES lux_benchmarks.runs(owner,run_id) ON DELETE CASCADE,
  event_id uuid PRIMARY KEY,
  finding_id uuid,
  kind text GENERATED ALWAYS AS ('finding'::text) STORED,
  FOREIGN KEY(owner,kind,finding_id) REFERENCES lux_records(owner,kind,id) ON DELETE CASCADE,
  recorded_by name NOT NULL DEFAULT session_user,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  observation jsonb NOT NULL
);

CREATE INDEX benchmark_observations_run ON lux_benchmarks.observations(owner,run_id);
CREATE INDEX benchmark_observations_finding ON lux_benchmarks.observations(owner,finding_id);
CREATE INDEX benchmark_checks_run ON lux_benchmarks.checks(owner,run_id);

-- Evidence expires independently. Resolve only IDs still attached to this run.
CREATE VIEW lux_benchmarks.findings AS
SELECT b.owner,b.run_id,f.id AS finding_id,f.data->>'code' AS code,
  f.data->>'severity' AS severity,f.data->>'status' AS status,
  f.data->>'verificationRunId' AS second_check_id,
  CASE WHEN f.data->>'suggestedFix' IS NOT NULL THEN f.id END AS suggestion_ref,
  CASE WHEN f.data ? 'evidenceIds' THEN ARRAY(
    SELECT e.id FROM lux_records e WHERE e.owner=b.owner AND e.kind='evidence'
      AND e.data->>'runId'=b.run_id::text AND f.data->'evidenceIds' ? e.id::text
  ) END AS evidence_ids
FROM lux_benchmarks.runs b JOIN lux_records f ON f.owner=b.owner
  AND f.kind='finding' AND f.data->>'runId'=b.run_id::text;
COMMIT;
