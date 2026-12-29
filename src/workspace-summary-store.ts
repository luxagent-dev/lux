import { bugFindingSql } from "./bug-suggestions.ts";
import {
  findingSeenAtSql,
  fixCheckColumnsSql,
  fixedAtSql,
} from "./fix-check.ts";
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
    // Runs hold their task and report. Read and unpack each one once.
    // Grouping matches bugs with checks at a steady cost; joins of these reads
    // compared every bug with every check when Postgres guessed low counts.
    `WITH started AS MATERIALIZED (
       SELECT data->>'createdAt' AS created,${statusRunSql("r")} AS counted,
         ${fixCheckColumnsSql}
       FROM (SELECT data||'{}'::jsonb AS data FROM lux_records
         WHERE owner=$1 AND kind='run' OFFSET 0) r
     ), found AS (
       SELECT id,max(original) AS original,max(seen_at) AS seen_at,
         max(created) AS created,max(closed_at) AS closed_at,
         bool_or(high) AS high,bool_or(bug) AS bug,max(checked) AS checked
       FROM (
         SELECT id::text AS id,data->>'duplicateOf' AS original,
           ${findingSeenAtSql} AS seen_at,data->>'createdAt' AS created,
           CASE WHEN coalesce(data->>'queueState','triage')=ANY($3::text[])
             THEN coalesce(data->>'updatedAt',data->>'createdAt') END AS closed_at,
           data->>'severity' IN ('high','critical') AS high,
           ${bugFindingSql()} AS bug,NULL::text[] AS checked
         FROM lux_records WHERE owner=$1 AND kind='finding'
         UNION ALL
         SELECT finding_id,NULL,NULL,NULL,NULL,NULL,NULL,checked
         FROM started WHERE checked IS NOT NULL
       ) one GROUP BY id
     ), bugs AS MATERIALIZED (
       SELECT created::timestamptz AS created,fixed_at IS NOT NULL AS fixed,
         coalesce(fixed_at,closed_at)::timestamptz AS ended,high
       FROM (
         -- A bug and its repeats share their checks and when they were seen.
         SELECT max(f.created) FILTER (WHERE own) AS created,
           max(f.closed_at) FILTER (WHERE own) AS closed_at,
           bool_or(f.high) FILTER (WHERE own) AS high,
           bool_or(f.bug) FILTER (WHERE own) AS bug,
           ${fixedAtSql("max(f.checked)", "max(f.seen_at)")} AS fixed_at
         FROM found f
         CROSS JOIN LATERAL (VALUES (f.id,true),(f.original,false)) k(id,own)
         WHERE k.id IS NOT NULL GROUP BY k.id
       ) groups WHERE bug
     ), days AS (
       SELECT d::date AS day, d AT TIME ZONE $2 AS starts,
         (d + interval '1 day') AT TIME ZONE $2 AS ends
       FROM generate_series(
         ((now() AT TIME ZONE $2)::date - ${SUMMARY_DAYS - 1})::timestamp,
         (now() AT TIME ZONE $2)::date::timestamp, interval '1 day') d
     ), runs AS MATERIALIZED (
       SELECT created::timestamptz AS created FROM started
       WHERE counted AND created::timestamptz >= (SELECT min(starts) FROM days)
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
