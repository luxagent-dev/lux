import { evidenceRun, expiredRun } from "./evidence-retention.ts";
import type { PostgresStore } from "./postgres.ts";

// Published fix runs whose review record was removed with expired evidence. A
// missing record alone proves nothing: the retention period of the fix, or of
// the run that found the bug, must be over and its evidence gone.
export async function expiredReviewRuns(
  store: Pick<PostgresStore, "query" | "owner">,
  runIds: string[],
) {
  if (!runIds.length) return new Set<string>();
  const { rows } = await store.query(
    `WITH fixes AS (
       SELECT x.id,x.data#>>'{repair,findingId}' AS finding FROM lux_records x
       WHERE x.owner=$1 AND x.kind='run' AND x.id=ANY($2::uuid[])
         AND jsonb_typeof(x.data->'repairResult')='object'
         AND NOT EXISTS(SELECT FROM lux_outcome_publications WHERE owner=$1 AND run_id=x.id)
     ), sources AS (
       SELECT id,id AS run_id FROM fixes
       UNION SELECT x.id,(f.data->>'runId')::uuid FROM fixes x
         JOIN lux_records f ON f.owner=$1 AND f.kind='finding' AND f.id=x.finding::uuid
     )
     SELECT DISTINCT s.id::text AS id FROM sources s
     JOIN lux_records r ON r.owner=$1 AND r.kind='run' AND r.id=s.run_id
     LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
     WHERE ${expiredRun}
       AND NOT EXISTS(SELECT FROM lux_records e WHERE e.kind='evidence' AND ${evidenceRun})
       AND NOT EXISTS(SELECT FROM lux_run_data_deletions WHERE owner=$1 AND run_id IN (s.id,r.id))`,
    [store.owner, runIds],
  );
  return new Set(rows.map((row) => row.id as string));
}

// The fix Lux published in this pull request, when its review expired.
export async function expiredReview(
  store: Pick<PostgresStore, "query" | "owner">,
  repository: string,
  number: number,
) {
  const [latest] = (
    await store.query(
      `SELECT id::text AS id,data#>>'{repair,branch}' AS branch,
         data#>>'{repair,findingId}' AS finding,data ? 'mergeVerification' AS merged
       FROM lux_records
       WHERE owner=$1 AND kind='run' AND data ? 'repair'
         AND lower(data#>>'{repair,repository}')=$2
         AND data#>>'{repairResult,number}'=$3
       ORDER BY sequence DESC LIMIT 1`,
      [store.owner, repository.toLowerCase(), String(number)],
    )
  ).rows;
  if (!latest || !(await expiredReviewRuns(store, [latest.id])).size) return;
  return {
    branch: latest.branch as string,
    findingId: latest.finding as string,
    merged: latest.merged as boolean,
  };
}
