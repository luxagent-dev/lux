import type { Pool } from "pg";
import {
  MAX_RUN_WAIT_MS,
  SCHEDULE_LATE_MS,
  SCHEDULE_WAIT_MS,
} from "./run-limits.ts";

// Record what the dispatcher actually saw. A first observation can be late.
// After a gap, observed_since must not vouch for uninterrupted service. Only
// admission knows the next occurrence, window, end date and actual conflicts.
export function captureScheduleWaits(pool: Pool, now: number) {
  return pool.query(
    `WITH due AS MATERIALIZED (
       SELECT a.owner,a.id,
         coalesce(a.data->>'scheduleWaitingSince',a.data->>'nextRunAt')::bigint AS due_at,
         a.data ? 'scheduleWaitingSince' AND
           a.data->>'scheduleBranchRetryAt'=a.data->>'nextRunAt' AS branch_wait,
         sha256(convert_to((a.data - ARRAY['updatedAt','listOrder','lastRunAt','queuedStart',
           'queuedStartError','nextRunAt','scheduleWaitingSince','scheduleBranchRetryAt'])::text,'UTF8')) AS revision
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
             AND coalesce(a.data->>'scheduleWaitingSince',a.data->>'nextRunAt')::bigint=s.due_at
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
    [now, MAX_RUN_WAIT_MS, SCHEDULE_WAIT_MS, SCHEDULE_LATE_MS],
  );
}
