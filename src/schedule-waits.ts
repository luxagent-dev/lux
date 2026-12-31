import type { Pool } from "pg";
import type { PostgresStore } from "./postgres.ts";
import {
  MAX_RUN_WAIT_MS,
  SCHEDULE_LATE_MS,
  SCHEDULE_WAIT_MS,
} from "./run-limits.ts";

// Off unless set, so an upgrade alone never changes when schedules start.
export const scheduleQueueEnabled = () =>
  process.env.LUX_SCHEDULE_QUEUE === "on";

// A retry moves nextRunAt, so a wait keeps the time it was first due.
const dueAtSql =
  "coalesce(a.data->>'scheduleWaitingSince',a.data->>'nextRunAt')::bigint";
// A different hash is an edit and ends a wait older than the usual lateness.
// Leave out what the server itself writes while a schedule waits. jsonb fixes
// the key order, and an update drops nulls that an insert kept. Changing this
// expression drops the waits that are open during that release.
export const scheduleRevisionSql = `sha256(convert_to(jsonb_strip_nulls(a.data - ARRAY['updatedAt','listOrder','lastRunAt','queuedStart',
           'queuedStartError','nextRunAt','scheduleWaitingSince','scheduleBranchRetryAt'])::text,'UTF8'))`;
// One missed dispatch is not an outage. A retry is due 30 seconds after its
// last check and may be another two minutes late.
const MAX_GAP_MS = SCHEDULE_LATE_MS + 30000;

// Record what the dispatcher actually saw. A first observation can be late.
// After a gap, observed_since must not vouch for uninterrupted service. Only
// admission knows the next occurrence, window, end date and actual conflicts.
export function captureScheduleWaits(pool: Pool, now: number) {
  return pool.query(
    `WITH due AS MATERIALIZED (
       SELECT a.owner,a.id,
         ${dueAtSql} AS due_at,
         a.data ? 'scheduleWaitingSince' AND
           a.data->>'scheduleBranchRetryAt'=a.data->>'nextRunAt' AS branch_wait,
         ${scheduleRevisionSql} AS revision
       FROM lux_records a
       WHERE a.kind='agent' AND a.data->>'archivedAt' IS NULL
         AND ((a.data->>'intervalMinutes')::int>0 OR a.data ? 'cronExpression')
         AND (a.data->>'nextRunAt')::bigint <= $1
         AND (a.owner NOT LIKE 'workspace:%' OR EXISTS (
           SELECT FROM lux_workspaces w WHERE w.owner=a.owner AND w.deleted_at IS NULL))
       -- A concurrent edit or account removal must not hold up other owners.
       FOR SHARE OF a SKIP LOCKED
     ), retired AS (
       DELETE FROM lux_schedule_waits s
       WHERE NOT EXISTS (SELECT FROM due WHERE owner=s.owner AND id=s.agent_id)
         -- Keep the same occurrence during an edit or before a retry is due.
         AND NOT EXISTS (
           SELECT FROM lux_records a WHERE a.owner=s.owner AND a.kind='agent' AND a.id=s.agent_id
             AND a.data->>'archivedAt' IS NULL AND a.data->>'nextRunAt' IS NOT NULL
             AND ((a.data->>'intervalMinutes')::int>0 OR a.data ? 'cronExpression')
             AND ${dueAtSql}=s.due_at
             AND (s.company IS NULL OR EXISTS (
               SELECT FROM lux_workspaces w WHERE w.owner=s.company AND w.deleted_at IS NULL)))
     )
     INSERT INTO lux_schedule_waits AS s(owner,agent_id,due_at,revision,observed_since,checked_at,deadline)
     SELECT owner,id,due_at,revision,$1,$1,due_at+CASE WHEN branch_wait THEN $2::bigint ELSE $3::bigint END
     FROM due
     ON CONFLICT(owner,agent_id) DO UPDATE SET
       observed_since=CASE WHEN s.due_at=excluded.due_at AND s.revision=excluded.revision
         AND excluded.checked_at-s.checked_at BETWEEN 0 AND $4::bigint
         THEN s.observed_since ELSE excluded.observed_since END,
       due_at=excluded.due_at,revision=excluded.revision,
       checked_at=excluded.checked_at,deadline=excluded.deadline`,
    [now, MAX_RUN_WAIT_MS, SCHEDULE_WAIT_MS, MAX_GAP_MS],
  );
}

// When the dispatcher first saw this exact occurrence. Undefined unless the
// capture of this tick recorded it and nothing has changed since. Call it under
// the workspace lock, after reading the agent.
export async function observedSchedule(
  store: PostgresStore,
  agentId: string,
  captured: number,
) {
  const { rows } = await store.query(
    `SELECT s.observed_since FROM lux_schedule_waits s
     JOIN lux_records a ON a.owner=s.owner AND a.kind='agent' AND a.id=s.agent_id
     WHERE s.owner=$1 AND s.agent_id=$2 AND s.checked_at=$3
       AND s.due_at=${dueAtSql} AND s.revision=${scheduleRevisionSql}
       AND (s.company IS NULL OR EXISTS (
         SELECT FROM lux_workspaces w WHERE w.owner=s.company AND w.deleted_at IS NULL))`,
    [store.owner, agentId, captured],
  );
  return rows[0] && Number(rows[0].observed_since);
}
