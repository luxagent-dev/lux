import { bugFindingSql } from "./bug-suggestions.ts";
import { findingFixedAtSql } from "./fix-check.ts";
import { getFindingWorkflow } from "./finding-queue.ts";
import { statusRunSql } from "./agent-status.ts";
import type { PostgresStore } from "./postgres.ts";
import {
  SUMMARY_DAYS,
  workspaceSummaryQuerySchema,
  type WorkspaceSummary,
} from "./workspace-summary.ts";

// The last 30 days of a workspace in numbers. A bug is a confirmed finding or
// a report the Fixes feed shows. It stays open until a fix check passes or
// someone closes its finding.
export async function workspaceSummary(
  store: PostgresStore,
  raw: unknown = {},
): Promise<WorkspaceSummary> {
  const { timeZone } = workspaceSummaryQuerySchema.parse(raw);
  const { states } = await getFindingWorkflow(store);
  const closed = states
    .filter((state) => state.category !== "open")
    .map((state) => state.key);
  const result = await store.query(
    // OFFSET 0 looks up each bug's fix once, not once for each use of it.
    `WITH bugs AS (
       SELECT (f.data->>'createdAt')::timestamptz AS created,
         x.fixed_at IS NOT NULL AS fixed,
         COALESCE(x.fixed_at::timestamptz, CASE
           WHEN coalesce(f.data->>'queueState','triage')=ANY($3::text[])
           THEN coalesce(f.data->>'updatedAt',f.data->>'createdAt')::timestamptz END) AS ended,
         f.data->>'severity' IN ('high','critical') AS high
       FROM lux_records f CROSS JOIN LATERAL (SELECT ${findingFixedAtSql("f")} AS fixed_at OFFSET 0) x
       WHERE f.owner=$1 AND f.kind='finding' AND ${bugFindingSql("f.data")}
     ), days AS (
       SELECT d::date AS day, d AT TIME ZONE $2 AS starts,
         (d + interval '1 day') AT TIME ZONE $2 AS ends
       FROM generate_series(
         ((now() AT TIME ZONE $2)::date - ${SUMMARY_DAYS - 1})::timestamp,
         (now() AT TIME ZONE $2)::date::timestamp, interval '1 day') d
     ), runs AS MATERIALIZED (
       SELECT (r.data->>'createdAt')::timestamptz AS created FROM lux_records r
       WHERE r.owner=$1 AND r.kind='run' AND ${statusRunSql("r")}
         AND (r.data->>'createdAt')::timestamptz >= (SELECT min(starts) FROM days)
     )
     SELECT to_char(day,'YYYY-MM-DD') AS date,
       (SELECT count(*)::int FROM bugs WHERE created>=starts AND created<ends) AS found,
       (SELECT count(*)::int FROM bugs WHERE fixed AND ended>=starts AND ended<ends) AS fixed,
       (SELECT count(*)::int FROM bugs WHERE created<ends AND (ended IS NULL OR ended>=ends)) AS open,
       (SELECT count(*)::int FROM runs WHERE created>=starts AND created<ends) AS runs,
       (SELECT count(*)::int FROM bugs WHERE ended IS NULL AND high) AS open_high
     FROM days ORDER BY day`,
    [store.owner, timeZone, closed],
  );
  const days = result.rows.map(({ open_high: _high, ...day }) => day);
  return {
    timeZone,
    openBugs: days.at(-1)?.open ?? 0,
    openHigh: result.rows.at(-1)?.open_high ?? 0,
    days,
  };
}
