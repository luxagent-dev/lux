import type { Run } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { expiredRun } from "./evidence-retention.ts";

// Called inside the publication transaction, including recovery after a
// timeout. A preview's pullRequest is the code under test, never a fix.
export async function recordPublication(
  store: PostgresStore,
  run: Run,
  githubId?: number,
) {
  const plan = run.repair,
    result = run.repairResult;
  if (!plan || !result) return;
  await store.query(
    `
    WITH source AS (
      SELECT f.id,r.id AS discovery_run
      FROM lux_records f JOIN lux_records r ON r.owner=f.owner AND r.kind='run'
        AND r.id=(f.data->>'runId')::uuid
      LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
      WHERE f.owner=$1 AND f.kind='finding' AND f.id=$2
        AND (NOT (${expiredRun}) OR EXISTS (
          SELECT FROM lux_repair_approvals a WHERE a.owner=f.owner
            AND a.run_id=$3 AND a.source_run_id=r.id AND a.github_id=$6
            AND a.used_at IS NOT NULL AND a.lease_until>now() AND a.lease IS NOT NULL
        ))
        AND NOT EXISTS (SELECT FROM lux_openai_keys WHERE owner=$1 AND deleted_at IS NOT NULL)
        AND NOT EXISTS (SELECT FROM lux_run_data_deletions WHERE owner=$1 AND run_id IN (r.id,$3::uuid))
    ), pull AS (
      INSERT INTO lux_outcome_pulls(owner,repository,number,github_id,context,discovery,fix)
      SELECT $1,coalesce((SELECT repository FROM lux_outcome_pulls WHERE owner=$1 AND github_id=$6 AND number=$5),$4),$5,$6,'unknown','lux','lux' FROM source
      ON CONFLICT(owner,repository,number) DO UPDATE SET
        github_id=coalesce(lux_outcome_pulls.github_id,excluded.github_id),current_repository=$4,
        urgent=true,history_due=false,page=1,due_at=now(),lease=NULL
      WHERE lux_outcome_pulls.github_id IS NULL OR excluded.github_id IS NULL
        OR lux_outcome_pulls.github_id=excluded.github_id
      RETURNING id
    )
    INSERT INTO lux_outcome_publications(owner,pull_id,run_id,finding_id,discovery_run_id,revision,commit_sha)
    SELECT $1,pull.id,$3,source.id,source.discovery_run,$7,$8 FROM source,pull
    ON CONFLICT(owner,run_id) DO NOTHING`,
    [
      store.owner,
      plan.findingId,
      run.id,
      plan.repository.toLowerCase(),
      result.number,
      githubId,
      plan.revision,
      result.commit,
    ],
  );
}
