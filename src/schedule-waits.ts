import type { Pool } from "pg";
import type { PostgresStore } from "./postgres.ts";
import { RUN_PROBLEM_ALERT } from "./run-problems.ts";
import {
  MAX_RUN_WAIT_MS,
  SCHEDULE_LATE_MS,
  SCHEDULE_WAIT_MS,
} from "./run-limits.ts";

// Operators see a time that Lux let pass for an hour.
const MISS_SHOWN_MS = RUN_PROBLEM_ALERT.seconds * 1000;
export const recentMissSql = `extract(epoch FROM now())*1000-${MISS_SHOWN_MS}`;

// A retry moves nextRunAt, so a wait keeps the time it was first due. An edit
// before this release could move nextRunAt and leave an older wait behind. A
// real wait ends before its limit, so a longer distance means it is left over.
const dueAtSql = `CASE WHEN (a.data->>'nextRunAt')::bigint-(a.data->>'scheduleWaitingSince')::bigint
     BETWEEN 0 AND CASE WHEN a.data->>'scheduleBranchRetryAt'=a.data->>'nextRunAt'
       THEN ${MAX_RUN_WAIT_MS} ELSE ${SCHEDULE_WAIT_MS} END-1
     THEN (a.data->>'scheduleWaitingSince')::bigint ELSE (a.data->>'nextRunAt')::bigint END`;
// One missed dispatch is not an outage. A retry is due 30 seconds after its
// last check and may be another two minutes late.
const MAX_GAP_MS = SCHEDULE_LATE_MS + 30000;

// Record what the dispatcher actually saw. A first observation can be late.
// After a gap, observed_since must not vouch for uninterrupted service. Only
// admission knows the next occurrence, window, end date and actual conflicts.
export function captureScheduleWaits(
  pool: Pick<Pool | PostgresStore, "query">,
  now: number,
) {
  return pool.query(
    `WITH due AS MATERIALIZED (
       SELECT a.owner,a.id,${dueAtSql} AS due_at
       FROM lux_records a
       WHERE a.kind='agent' AND a.data->>'archivedAt' IS NULL
         AND ((a.data->>'intervalMinutes')::int>0 OR a.data ? 'cronExpression')
         AND (a.data->>'nextRunAt')::bigint <= $1
         AND (a.owner NOT LIKE 'workspace:%' OR EXISTS (
           SELECT FROM lux_workspaces w WHERE w.owner=a.owner AND w.deleted_at IS NULL))
       -- A concurrent edit or account removal must not hold up other owners.
       FOR SHARE OF a SKIP LOCKED
     ), held AS MATERIALIZED (
       -- Nor must a writer that holds a record. The next dispatch takes it.
       SELECT owner,agent_id FROM lux_schedule_waits FOR UPDATE SKIP LOCKED
     ), retired AS (
       DELETE FROM lux_schedule_waits s USING held
       WHERE s.owner=held.owner AND s.agent_id=held.agent_id
         AND NOT EXISTS (SELECT FROM due WHERE owner=s.owner AND id=s.agent_id)
         AND (s.missed_at IS NULL OR s.missed_at<=$1-${MISS_SHOWN_MS})
         -- Keep the same occurrence during an edit or before a retry is due.
         AND NOT EXISTS (
           SELECT FROM lux_records a WHERE a.owner=s.owner AND a.kind='agent' AND a.id=s.agent_id
             AND a.data->>'archivedAt' IS NULL AND a.data->>'nextRunAt' IS NOT NULL
             AND ((a.data->>'intervalMinutes')::int>0 OR a.data ? 'cronExpression')
             AND ${dueAtSql}=s.due_at
             AND (s.company IS NULL OR EXISTS (
               SELECT FROM lux_workspaces w WHERE w.owner=s.company AND w.deleted_at IS NULL)))
     )
     INSERT INTO lux_schedule_waits AS s(owner,agent_id,due_at,observed_since,checked_at)
     SELECT owner,id,due_at,$1,$1 FROM due
     WHERE EXISTS (SELECT FROM held WHERE held.owner=due.owner AND held.agent_id=due.id)
       OR NOT EXISTS (SELECT FROM lux_schedule_waits w WHERE w.owner=due.owner AND w.agent_id=due.id)
     ON CONFLICT(owner,agent_id) DO UPDATE SET
       observed_since=CASE WHEN s.due_at=excluded.due_at
         AND excluded.checked_at-s.checked_at BETWEEN 0 AND $2::bigint
         THEN s.observed_since ELSE excluded.observed_since END,
       due_at=excluded.due_at,checked_at=excluded.checked_at`,
    [now, MAX_GAP_MS],
  );
}

// When the dispatcher first saw this exact occurrence. Undefined unless the
// capture of this tick recorded it and its time has not changed since. Call it
// under the workspace lock, after reading the agent.
export async function observedSchedule(
  store: PostgresStore,
  agentId: string,
  captured: number,
) {
  const { rows } = await store.query(
    `SELECT s.observed_since FROM lux_schedule_waits s
     JOIN lux_records a ON a.owner=s.owner AND a.kind='agent' AND a.id=s.agent_id
     WHERE s.owner=$1 AND s.agent_id=$2 AND s.checked_at=$3 AND s.due_at=${dueAtSql}`,
    [store.owner, agentId, captured],
  );
  return rows[0] && Number(rows[0].observed_since);
}

// A skipped time can be followed by one that is due already. This dispatch has
// seen that one too, so it gets its full wait. Operators hear of a time that
// Lux let pass, not of one that the workspace's own work or limits held up.
export async function recordSkippedSchedule(
  store: PostgresStore,
  agentId: string,
  captured: number,
  missed: boolean,
) {
  await store.query(
    `UPDATE lux_schedule_waits s SET due_at=coalesce(${dueAtSql},s.due_at),
       observed_since=$3,checked_at=$3,missed_at=CASE WHEN $4 THEN $3 ELSE s.missed_at END
     FROM lux_records a WHERE a.owner=s.owner AND a.kind='agent' AND a.id=s.agent_id
       AND s.owner=$1 AND s.agent_id=$2`,
    [store.owner, agentId, captured, missed],
  );
}

// A plain interval never skips a time, so its starts could fail for ever.
// Operators hear of any failed start once its time is an hour old.
export async function recordFailedStarts(
  pool: Pick<Pool | PostgresStore, "query">,
  agentIds: string[],
  captured: number,
) {
  await pool.query(
    `UPDATE lux_schedule_waits w SET missed_at=$2 FROM (
       SELECT owner,agent_id FROM lux_schedule_waits
       WHERE agent_id=ANY($1) AND due_at<=$2::bigint-${SCHEDULE_WAIT_MS}
       FOR UPDATE SKIP LOCKED) free
     WHERE w.owner=free.owner AND w.agent_id=free.agent_id`,
    [agentIds, captured],
  );
}
