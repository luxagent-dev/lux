import { requireOperator } from "./operator-access.ts";
import { ensure, redact } from "./domain.ts";
import { operatorRunsQuery } from "./operational-log-inputs.ts";
import { admitOperationalUsage } from "./operator-logs.ts";
import { RUN_PROBLEM_SQL } from "./run-problems.ts";
import type { PostgresStore } from "./postgres.ts";

type Access = { owner: string; scopes: string[] };
export async function requireOperatorRead(
  store: PostgresStore,
  access?: Access,
) {
  await requireOperator(store, "read");
  ensure(
    !access ||
      (access.owner === store.owner && access.scopes.includes("observe")),
    "An observe scope is required.",
    403,
  );
}

// Shared by operator reads of other accounts' records.
export async function admitOperatorRead(store: PostgresStore, access?: Access) {
  await requireOperatorRead(store, access);
  await admitOperationalUsage(store, "operator-records", 1, 30, 2000);
}

const WINDOW_MS = 7 * 24 * 60 * 60000;
// Every account's runs, newest first. Lux facts only: what a run tested, was
// told, and reported stays with its account. A blocked run's error is text the
// agent wrote, so an error is shown only when Lux or its provider wrote it.
export async function listOperatorRuns(
  store: PostgresStore,
  raw: unknown,
  access?: { owner: string; scopes: string[] },
) {
  const input = operatorRunsQuery.parse(raw);
  await admitOperatorRead(store, access);
  const since = input.since || new Date(Date.now() - WINDOW_MS).toISOString();
  // Saved times are UTC text in one format, so they compare in time order.
  const matching = `kind='run' AND data->>'createdAt'>=$1
    AND ($2::text IS NULL OR data->>'state'=$2) AND ($3::text IS NULL OR owner=$3)
    AND (NOT $4::boolean OR ${RUN_PROBLEM_SQL})`;
  const values = [
    new Date(since).toISOString(),
    input.state ?? null,
    input.owner ?? null,
    input.problems,
  ];
  const [page, reasons] = await Promise.all([
    store.query(
      `WITH page AS (
        SELECT owner,id,sequence,data FROM lux_records
        WHERE ${matching} AND ($5::bigint IS NULL OR sequence<$5)
        ORDER BY sequence DESC LIMIT $6
      )
      SELECT owner,id,sequence::text AS sequence,data->>'state' AS state,
        data->>'stopReason' AS reason,
        ${RUN_PROBLEM_SQL} AS problem,
        CASE WHEN data->>'state'='failed' OR (data->>'state'='stopped' AND ${RUN_PROBLEM_SQL}) THEN data->>'error' END AS failure,
        data->>'agentId' AS "agentId",data->>'model' AS model,
        data->>'execution' AS execution,data->>'source' AS source,
        data->>'phase' AS phase,(data->>'actions')::int AS actions,
        data->>'createdAt' AS "createdAt",data->>'completedAt' AS "completedAt",
        data->>'nativeLastReconciledAt' AS "lastCheckedAt",
        (SELECT COALESCE(sum(estimated_usd_micros),0) FROM lux_model_usage u
          WHERE u.owner=page.owner AND u.run_id=page.id)::float8
        +(SELECT COALESCE(sum(worker_estimated_usd_micros),0) FROM lux_reservations r
          WHERE r.owner=page.owner AND r.run_id=page.id)::float8 AS "estimatedUsdMicros"
      FROM page ORDER BY page.sequence DESC`,
      [...values, input.cursor ?? null, input.limit + 1],
    ),
    store.query(
      `SELECT data->>'state' AS state,COALESCE(data->>'stopReason','The agent did not start') AS reason,
        ${RUN_PROBLEM_SQL} AS problem,
        count(*)::int AS runs,count(DISTINCT owner)::int AS accounts
      FROM lux_records WHERE ${matching} AND (data->>'state' IN ('failed','blocked') OR ${RUN_PROBLEM_SQL})
      GROUP BY 1,2,3 ORDER BY runs DESC,state,reason LIMIT 50`,
      values,
    ),
  ]);
  const rows = page.rows.slice(0, input.limit);
  return {
    since,
    runs: rows.map((run) => ({
      ...run,
      sequence: undefined,
      failure: run.failure ? redact(String(run.failure)).slice(0, 1000) : null,
    })),
    reasons: reasons.rows,
    nextCursor:
      page.rows.length > input.limit ? String(rows.at(-1)!.sequence) : null,
  };
}
