import type { Pool } from "pg";
import * as z from "zod";
import { pullReference } from "./benchmark-inputs.ts";
import {
  benchmarkStore,
  costs,
  eligibleInvestigation,
  findingIds,
  runCostSql,
  wakeBenchmarkLinks,
} from "./benchmarks.ts";
import { githubLimit } from "./github-limit.ts";
import { identityKind } from "./identity.ts";
import { log } from "./operational-logs.ts";
import { pauseOutcomes } from "./outcome-refresh.ts";
import { PostgresStore } from "./postgres.ts";

// The one workspace whose finished public runs join Benchmarks on their own.
// Only the deployment can choose it. Unset means off.
export const benchmarkWorkspace = () =>
  (identityKind() === "clerk" && process.env.LUX_BENCHMARK_WORKSPACE?.trim()) ||
  null;

const finished = `(r.data->>'state' IN ('completed','stopped','failed')
  OR (r.data->>'state'='blocked' AND coalesce(r.data->>'completedAt','')<>''))`;

// Keep in step with eligibleInvestigation, which checks each run again. Skip
// saved runs before reading any run's data.
const waiting = (
  owner: string,
) => `SELECT r.id,r.sequence,coalesce(s.attempts,0) AS attempts,
    lower(r.data#>>'{investigation,repository}') AS repository,
    coalesce(s.retry_at,(r.data->>'completedAt')::timestamptz,'epoch') AS due
  FROM (
    SELECT owner,id FROM lux_records WHERE owner=${owner} AND kind='run'
    EXCEPT SELECT owner,run_id FROM lux_benchmark_runs WHERE owner=${owner}
    EXCEPT SELECT owner,run_id FROM lux_benchmark_skips WHERE owner=${owner} AND retry_at='infinity'
  ) c JOIN lux_records r ON r.owner=c.owner AND r.kind='run' AND r.id=c.id
  LEFT JOIN lux_benchmark_skips s ON s.run_id=r.id
  WHERE ${finished} AND r.data#>>'{investigation,repository}' IS NOT NULL
    AND coalesce(r.data#>>'{investigation,private}','false')='false'
    AND r.data#>>'{snapshot,project,privateRepository}' IS NULL
    AND r.data->>'pullRequest' IS NULL AND r.data->>'repair' IS NULL
    AND r.data->>'fixCheck' IS NULL AND r.data->>'nativeCheck' IS NULL
    AND NOT EXISTS(SELECT FROM lux_workspaces w WHERE w.owner=r.owner AND w.deleted_at IS NOT NULL)
    AND NOT EXISTS(SELECT FROM lux_openai_keys k WHERE k.owner=r.owner AND k.deleted_at IS NOT NULL)`;

// Checks share the 48 anonymous GitHub requests Lux allows itself each hour.
const spent = "requests>=48 AND window_start>now()-interval '1 hour'";
const batched = () => !!process.env.LUX_OUTCOME_GITHUB_CONNECTION;

/** When the next run is due, for the workspace in this query parameter. */
export const benchmarkDueSql = (owner: string) =>
  `SELECT greatest(min(due),(SELECT CASE WHEN ${spent} THEN window_start+interval '1 hour'
     ${batched() ? "" : "ELSE resume_at"} END FROM lux_outcome_budget))
   FROM (${waiting(`${owner}::text`)}) waiting HAVING count(*)>0`;

// Takes the runs of the repository that has waited longest. They stay out until
// their next attempt unless GitHub confirms the repository, even after a crash.
async function claim(pool: Pool, owner: string) {
  const { rows } = await pool.query<{
    id: string;
    repository: string;
    at: string;
  }>(
    `WITH waiting AS MATERIALIZED (SELECT * FROM (${waiting("$1")}) w WHERE due<=now()),
     repository AS (SELECT repository FROM waiting ORDER BY due,sequence LIMIT 1),
     budget AS (
       UPDATE lux_outcome_budget SET
         window_start=CASE WHEN window_start<=now()-interval '1 hour' THEN now() ELSE window_start END,
         requests=CASE WHEN window_start<=now()-interval '1 hour' THEN 1 ELSE requests+1 END,
         resume_at=CASE WHEN NOT $2 AND requests>=47 AND window_start>now()-interval '1 hour'
           THEN window_start+interval '1 hour' ELSE resume_at END
       WHERE NOT (${spent}) AND ($2 OR resume_at<=now()) AND EXISTS(SELECT FROM repository)
       RETURNING singleton
     ), claimed AS (
       INSERT INTO lux_benchmark_skips(run_id,owner,attempts,retry_at)
       SELECT w.id,$1,w.attempts+1,now()+least(interval '1 day',interval '5 minutes'*power(2,least(w.attempts,9)))
       FROM waiting w JOIN repository USING(repository) CROSS JOIN budget
       ORDER BY w.due,w.sequence LIMIT 20
       ON CONFLICT(run_id) DO UPDATE SET attempts=excluded.attempts,retry_at=excluded.retry_at
         WHERE lux_benchmark_skips.retry_at<>'infinity'
       RETURNING run_id
     ) SELECT c.run_id AS id,repository.repository,now()::text AS at FROM claimed c CROSS JOIN repository`,
    [owner, batched()],
  );
  return rows;
}

const publicRepository = z.object({
  private: z.literal(false),
  language: z.string().nullish(),
});

// Read without credentials, so only a public repository can answer.
async function readRepository(
  pool: Pool,
  repository: string,
  deadline: number,
  request: typeof fetch,
) {
  if (pullReference(repository + "#1")?.repository !== repository) return;
  const response = await request(`https://api.github.com/repos/${repository}`, {
    signal: AbortSignal.timeout(
      Math.max(1, Math.min(5000, deadline - Date.now())),
    ),
    cache: "no-store",
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  }).catch(() => undefined);
  if (!response) return;
  if (githubLimit(response)) {
    await pool.query(
      "UPDATE lux_outcome_budget SET window_start=now(),requests=48",
    );
    // A connection has its own quota, so its checks go on.
    if (!batched()) await pauseOutcomes(pool, response);
  }
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  return publicRepository.safeParse(await response.json().catch(() => null))
    .data;
}

async function add(
  benchmarks: PostgresStore,
  workspace: PostgresStore,
  { id, repository, at }: { id: string; repository: string; at: string },
  language: string | null | undefined,
) {
  const run = await workspace.get("run", id);
  if (!eligibleInvestigation(run)) return;
  const cost = await costs(workspace, run, await findingIds(workspace, id));
  await benchmarks.transaction(async () => {
    // A person can mark, remove or continue the run while GitHub is answering.
    const added = await benchmarks.query(
      `INSERT INTO lux_benchmark_runs(run_id,owner,repository,usd_micros,check_usd_micros,language,synced_at)
       SELECT r.id,r.owner,$3,$4,$5,$6,$7::timestamptz FROM lux_records r
       WHERE r.owner=$1 AND r.kind='run' AND r.id=$2 AND ${finished}
         AND NOT EXISTS(SELECT FROM lux_benchmark_skips WHERE run_id=$2 AND retry_at='infinity')
       ON CONFLICT DO NOTHING`,
      [
        workspace.owner,
        id,
        repository,
        cost.run,
        cost.checks,
        language ?? null,
        at,
      ],
    );
    if (!added.rowCount) return;
    await benchmarks.query(
      `INSERT INTO lux_benchmark_results(run_id,finding_id,result)
       SELECT $2::uuid,id,'unchecked' FROM lux_records
       WHERE owner=$1 AND kind='finding' AND data->>'runId'=$2::uuid::text`,
      [workspace.owner, id],
    );
    await benchmarks.query("DELETE FROM lux_benchmark_skips WHERE run_id=$1", [
      id,
    ]);
    await wakeBenchmarkLinks(benchmarks, workspace.owner, id, repository);
  });
}

// Checks of its findings, and a continuation, can change a saved run. Findings
// a person left out are older than synced_at, so they stay out.
async function syncRuns(
  benchmarks: PostgresStore,
  workspace: PostgresStore,
  deadline: number,
) {
  const { rows } = await workspace.query(
    `SELECT m.run_id AS id,m.repository,now()::text AS at
     FROM lux_benchmark_runs m JOIN lux_records r ON r.owner=m.owner AND r.kind='run' AND r.id=m.run_id
     WHERE m.owner=$1 AND ${finished} AND EXISTS(
       SELECT FROM (
         SELECT m.run_id AS id UNION ALL
         SELECT c.id FROM lux_records f JOIN lux_records c ON c.owner=f.owner AND c.kind='run'
           AND coalesce(c.data->'nativeCheck'->>'findingId',c.data->'fixCheck'->>'findingId')=f.id::text
         WHERE f.owner=m.owner AND f.kind='finding' AND f.data->>'runId'=m.run_id::text
       ) related WHERE
         EXISTS(SELECT FROM lux_model_usage u WHERE u.owner=m.owner AND u.run_id=related.id AND u.updated_at>m.synced_at)
         OR EXISTS(SELECT FROM lux_reservations v WHERE v.owner=m.owner AND v.run_id=related.id AND v.settled_at>m.synced_at)
       UNION ALL
       SELECT FROM lux_records f WHERE f.owner=m.owner AND f.kind='finding' AND f.data->>'runId'=m.run_id::text
         AND (f.data->>'createdAt')::timestamptz>m.synced_at
     ) ORDER BY m.synced_at LIMIT 10`,
    [workspace.owner],
  );
  for (const { id, repository, at } of rows) {
    if (Date.now() >= deadline) return;
    try {
      const run = await workspace.get("run", id);
      const cost = await costs(workspace, run, await findingIds(workspace, id));
      await benchmarks.transaction(async () => {
        await benchmarks.query(
          `INSERT INTO lux_benchmark_results(run_id,finding_id,result)
         SELECT m.run_id,f.id,'unchecked' FROM lux_benchmark_runs m JOIN lux_records f
           ON f.owner=m.owner AND f.kind='finding' AND f.data->>'runId'=m.run_id::text
         WHERE m.run_id=$1 AND (f.data->>'createdAt')::timestamptz>m.synced_at
         ON CONFLICT DO NOTHING`,
          [id],
        );
        // A person's save can land after these costs were read. Its costs
        // are newer, so they stay.
        await benchmarks.query(
          `UPDATE lux_benchmark_runs m SET synced_at=$2::timestamptz,
           usd_micros=${runCostSql("$3")},check_usd_micros=$4
         WHERE run_id=$1 AND synced_at<=$2::timestamptz`,
          [id, at, cost.run, cost.checks],
        );
        await wakeBenchmarkLinks(benchmarks, workspace.owner, id, repository);
      });
    } catch (error) {
      log.error("A benchmark's costs need another attempt.", id, error);
    }
  }
}

/** Adds the chosen workspace's finished public runs, one repository at a time. */
export async function addFinishedRuns(
  pool: Pool,
  deadline: number,
  request = fetch,
) {
  const owner = benchmarkWorkspace();
  if (!owner || Date.now() >= deadline) return;
  const benchmarks = benchmarkStore(pool);
  const workspace = new PostgresStore(owner, pool);
  await syncRuns(benchmarks, workspace, deadline);
  // A claim spends a GitHub request and pushes its runs back, so it needs time
  // left to use the answer.
  if (Date.now() >= deadline) return;
  const runs = await claim(pool, owner);
  if (!runs.length) return;
  const repository = await readRepository(
    pool,
    runs[0]!.repository,
    deadline,
    request,
  );
  if (!repository) return;
  for (const run of runs) {
    if (Date.now() >= deadline) return;
    try {
      await add(benchmarks, workspace, run, repository.language);
    } catch (error) {
      log.error("A benchmark needs another attempt.", run.id, error);
    }
  }
}
