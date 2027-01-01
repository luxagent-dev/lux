import { WORKER_PROTOCOL } from "./worker-protocol.ts";
import { requireOperator } from "./operator-access.ts";
import { ensure } from "./domain.ts";
import type { Run } from "./domain.ts";
import { monitoringSetup } from "./monitoring.ts";
import { NATIVE_RUN_SQL } from "./native-execution.ts";
import {
  cleanupPending,
  expiredRun,
  evidenceExpiresAt,
  evidenceRun,
} from "./evidence-retention.ts";
import { recentMissSql, scheduleQueueEnabled } from "./schedule-waits.ts";
import { RUN_PROBLEM_ALERT, recentRunProblemSql } from "./run-problems.ts";
import type { PostgresStore } from "./postgres.ts";
import { DELIVERY_ATTEMPTS } from "./delivery-retry.ts";

export async function recordReconciliation(
  store: PostgresStore,
  state: "started" | "completed" | "failed",
  changed = false,
) {
  await store.query(
    `INSERT INTO lux_reconciliation_health(id,started_at,completed_at,failures,changed_at)
    VALUES('dispatch',now(),CASE WHEN $1='completed' THEN now() END,CASE WHEN $1='failed' THEN 1 ELSE 0 END,CASE WHEN $2 THEN now() END)
    ON CONFLICT(id) DO UPDATE SET
      started_at=CASE WHEN $1='started' THEN now() ELSE lux_reconciliation_health.started_at END,
      completed_at=CASE WHEN $1='completed' THEN now() ELSE lux_reconciliation_health.completed_at END,
      failures=CASE WHEN $1='failed' THEN lux_reconciliation_health.failures+1 WHEN $1='completed' THEN 0 ELSE lux_reconciliation_health.failures END,
      changed_at=CASE WHEN $2 THEN now() ELSE lux_reconciliation_health.changed_at END,
      idle_until=CASE WHEN $1='started' THEN lux_reconciliation_health.idle_until ELSE NULL END`,
    [state, changed],
  );
}
// The cron skips the database until this time unless a write wakes it.
export async function recordIdle(store: PostgresStore, until: number) {
  await store.query(
    "UPDATE lux_reconciliation_health SET idle_until=$1 WHERE id='dispatch'",
    [new Date(until)],
  );
}
// Notes that a check of this run started and returns the run. Returns nothing,
// and notes nothing, for a run that is missing, that Lux does not host, or whose
// data is being deleted.
export async function recordNativeCheck(
  store: PostgresStore,
  id: string,
): Promise<Run | undefined> {
  const result = await store.query(
    `UPDATE lux_records SET data=data || jsonb_build_object('vanillaCheckedAt',$3::bigint)
     WHERE owner=$1 AND kind='run' AND id=$2 AND ${NATIVE_RUN_SQL}
     AND NOT EXISTS (SELECT 1 FROM lux_run_data_deletions d WHERE d.owner=$1 AND d.run_id=$2
       AND NOT (d.state='stopping' AND d.deletion_started_at IS NULL))
     RETURNING data`,
    [store.owner, id, Date.now()],
  );
  return result.rows[0]?.data;
}
export async function recordNativeProgress(
  store: PostgresStore,
  id: string,
  success: boolean,
): Promise<Run> {
  const result = await store.query(
    `UPDATE lux_records SET data=jsonb_strip_nulls(data || jsonb_build_object(
    'nativeLastReconciledAt',CASE WHEN $3::boolean THEN to_jsonb($4::text) ELSE data->'nativeLastReconciledAt' END,
    'nativeReconciliationFailures',CASE WHEN $3::boolean THEN 0 ELSE LEAST(1000000,COALESCE((data->>'nativeReconciliationFailures')::int,0)+1) END))
    WHERE owner=$1 AND kind='run' AND id=$2 RETURNING data`,
    [store.owner, id, success, new Date().toISOString()],
  );
  ensure(result.rowCount === 1, "Run not found.", 404);
  return result.rows[0].data;
}

const thresholds = {
  queued: 180,
  run_reconciliation: 300,
  stop_cleanup: 300,
  // Not waiting work: runs of the last hour that Lux could not finish.
  run_failures: RUN_PROBLEM_ALERT.seconds,
  schedule: 600,
  notification: 900,
  usage_delivery: 900,
  retention: 86400,
  evidence_sweep: 86400,
  deleted_account: 300,
  run_admission: 1800,
  audit_stream: 900,
  data_erasure: 900,
  private_connector: 180,
} as const;
type Stage = keyof typeof thresholds;
// Runs r whose own state still needs stop cleanup. Keep this identical to the
// lux_runs_stop_cleanup index predicate, so the minute check reads only those
// runs instead of every run ever created.
const stopCleanupRun = `(r.data->>'uncertainWrite'='true' OR (r.data->'apiVault' IS NOT NULL AND r.data#>>'{apiVault,state}' IS DISTINCT FROM 'deleted') OR r.data->>'state' IN ('stopping','cleaning'))`;
interface Sample {
  owner?: string;
  runId?: string;
  attemptId?: string;
  id?: string;
  lastSuccessAt?: string;
  failures: number;
}
interface Backlog {
  stage: Stage;
  pending: number;
  overdue: number;
  oldestAgeSeconds: number;
  samples: Sample[];
  recovery?: { action: string; command: string };
}

// Aggregate authoritative progress. A recent attempt or a successful cron HTTP
// response cannot reset an individual operation's last successful reconciliation.
// Prefix sweeps stay pending from expiry through partial/failed attempts. Only a
// completed sweep removes them; attempts never reset the retention grace period.
export async function operationalHealth(store: PostgresStore) {
  const clock = (
    await store.query(
      "SELECT started_at,completed_at,failures,idle_until FROM lux_reconciliation_health WHERE id='dispatch'",
    )
  ).rows[0];
  const rows = (
    await store.query(`WITH work AS (
    SELECT 'queued' stage,r.id::text id,r.id::text run_id,r.data->>'sessionAttempt' attempt,
      COALESCE(r.data#>>'{continuation,createdAt}',r.data->>'createdAt')::timestamptz at,
      NULL::text last_success,0 failures FROM lux_records r
      WHERE r.kind='run' AND r.data->>'state'='queued'
    UNION ALL SELECT 'run_reconciliation',r.id::text,r.id::text,r.data->>'sessionAttempt',
      COALESCE(r.data->>'nativeLastReconciledAt',r.data#>>'{continuation,createdAt}',r.data->>'createdAt')::timestamptz,
      r.data->>'nativeLastReconciledAt',COALESCE((r.data->>'nativeReconciliationFailures')::int,0)
      FROM lux_records r WHERE r.kind='run' AND ${NATIVE_RUN_SQL.replaceAll("data->", "r.data->").replaceAll("data ?", "r.data ?")}
      AND r.data->>'state' IN ('queued','running','verifying','pausing','paused','stopping','cleaning','blocked')
      AND r.data->>'completedAt' IS NULL
    UNION ALL SELECT 'run_reconciliation',j.run_id::text,j.run_id::text,j.attempt_id::text,COALESCE(j.heartbeat_at,j.started_at,j.created_at),j.heartbeat_at::text,CASE WHEN j.error IS NULL THEN 0 ELSE 1 END FROM lux_jobs j WHERE j.state<>'retired'
    UNION ALL SELECT 'stop_cleanup',r.id::text,r.id::text,r.data->>'sessionAttempt',
      COALESCE(r.data->>'stoppingAt',r.data->>'createdAt')::timestamptz,r.data->>'nativeLastReconciledAt',COALESCE((r.data->>'nativeReconciliationFailures')::int,0)
      FROM lux_records r WHERE r.kind='run' AND ${stopCleanupRun}
      -- Lux cannot act on a run it released without confirming cleanup.
      AND r.data->>'cleanupUnconfirmedAt' IS NULL
    UNION ALL SELECT 'stop_cleanup',r.id::text,r.id::text,r.data->>'sessionAttempt',
      COALESCE(r.data->>'stoppingAt',r.data->>'createdAt')::timestamptz,r.data->>'nativeLastReconciledAt',COALESCE((r.data->>'nativeReconciliationFailures')::int,0)
      FROM (SELECT DISTINCT owner,(data->>'runId')::uuid run_id FROM lux_records
        WHERE kind='resource' AND data->>'state'<>'complete') x
      JOIN lux_records r ON r.owner=x.owner AND r.kind='run' AND r.id=x.run_id
      WHERE ${stopCleanupRun} IS NOT TRUE
    UNION ALL SELECT 'run_failures',r.id::text,r.id::text,r.data->>'sessionAttempt',(r.data->>'completedAt')::timestamptz,NULL,0
      FROM lux_records r WHERE ${recentRunProblemSql("r")}
    UNION ALL SELECT 'schedule',r.id::text,NULL,NULL,to_timestamp((r.data->>'nextRunAt')::bigint/1000.0),
      -- A long queue is normal while the dispatcher still sees every wait.
      ${scheduleQueueEnabled() ? "to_timestamp(w.checked_at/1000.0)::text" : "NULL"},0
      FROM lux_records r LEFT JOIN lux_schedule_waits w ON w.owner=r.owner AND w.agent_id=r.id WHERE r.kind='agent' AND r.data->>'archivedAt' IS NULL AND (COALESCE((r.data->>'intervalMinutes')::int,0)>0 OR r.data ? 'cronExpression') AND r.data->>'nextRunAt' IS NOT NULL
      AND (r.data->>'nextRunAt')::bigint<extract(epoch FROM now())*1000
    -- Times of the last hour that Lux let pass.
    UNION ALL SELECT 'schedule',w.agent_id::text,NULL,NULL,to_timestamp(w.missed_at/1000.0),NULL,1
      FROM lux_schedule_waits w WHERE w.missed_at>${recentMissSql}
    UNION ALL SELECT 'notification',d.id::text,d.event_payload#>>'{run,id}',NULL,CASE WHEN d.status='pending' AND d.attempts=0 THEN GREATEST(d.created_at,d.next_attempt_at) ELSE d.created_at END,NULL,d.attempts
      FROM lux_webhook_deliveries d WHERE d.status IN ('pending','sending','failed')
    UNION ALL SELECT 'notification','discord:'||d.run_id::text,d.run_id::text,NULL,d.next_attempt_at,NULL,d.attempts FROM lux_discord_run_threads d WHERE d.status IN ('pending','sending','failed')
    UNION ALL SELECT 'notification','slack:'||d.run_id::text,d.run_id::text,NULL,d.next_attempt_at,NULL,d.attempts FROM lux_slack_run_threads d WHERE d.status IN ('pending','sending','failed')
    UNION ALL SELECT 'usage_delivery',m.transaction_id::text,m.run_id::text,NULL,m.created_at,NULL,m.attempts
      FROM lux_metronome_usage_events m WHERE m.status<>'delivered'
    UNION ALL SELECT 'retention',e.id::text,r.id::text,NULL,
      ${evidenceExpiresAt},NULL,
      CASE WHEN e.evidence_cleanup_attempted_at IS NULL THEN 0 ELSE 1 END
      FROM lux_records e JOIN lux_records r ON ${evidenceRun}
      LEFT JOIN lux_evidence_retention p ON p.owner=r.owner WHERE e.kind='evidence' AND ${cleanupPending} AND ${expiredRun}
    UNION ALL SELECT 'evidence_sweep',r.id::text,r.id::text,NULL,
      ${evidenceExpiresAt},NULL,0
      FROM lux_records r LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
      LEFT JOIN lux_evidence_sweeps s ON s.owner=r.owner AND s.run_id=r.id
      WHERE r.kind='run' AND ${cleanupPending} AND ${expiredRun} AND s.completed_at IS NULL
    UNION ALL SELECT 'deleted_account',k.owner,NULL,NULL,k.deleted_at,NULL,0 FROM lux_openai_keys k
      WHERE k.deleted_at IS NOT NULL AND (k.value IS NOT NULL OR EXISTS(SELECT 1 FROM lux_secrets s WHERE s.owner=k.owner) OR EXISTS(SELECT 1 FROM lux_github_installations g WHERE g.owner=k.owner) OR EXISTS(SELECT 1 FROM lux_private_repositories q WHERE q.owner=k.owner) OR EXISTS(SELECT 1 FROM lux_private_code c WHERE c.owner=k.owner) OR EXISTS(SELECT 1 FROM lux_trace_secrets t WHERE t.owner=k.owner) OR EXISTS(SELECT 1 FROM lux_saved_provider_keys n WHERE n.owner=k.owner) OR EXISTS(SELECT 1 FROM lux_provider_keys p WHERE p.owner=k.owner))
  ), assessed AS (SELECT *,CASE WHEN stage='run_failures' THEN count(*) OVER (PARTITION BY stage)>=${RUN_PROBLEM_ALERT.runs} ELSE (at IS NULL OR extract(epoch FROM now()-at)>CASE stage WHEN 'queued' THEN 180 WHEN 'run_reconciliation' THEN 300 WHEN 'stop_cleanup' THEN 300 WHEN 'schedule' THEN 600 WHEN 'notification' THEN 900 WHEN 'usage_delivery' THEN 900 WHEN 'retention' THEN 86400 WHEN 'evidence_sweep' THEN 86400 ELSE 300 END AND NOT (stage='schedule' AND last_success IS NOT NULL AND last_success::timestamptz>now()-interval '10 minutes') OR (stage='schedule' AND failures>0) OR (stage='run_reconciliation' AND failures>=3) OR (stage IN ('notification','usage_delivery') AND failures>=${DELIVERY_ATTEMPTS})) END AS overdue FROM work), ranked AS (SELECT *,row_number() OVER(PARTITION BY stage ORDER BY overdue DESC,at NULLS FIRST,id) rank FROM assessed)
    SELECT stage,count(*)::int pending,
      COALESCE(max(GREATEST(0,extract(epoch FROM now()-at))),0)::float8 oldest_age_seconds,
      count(*) FILTER(WHERE overdue)::int overdue,
      COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',id,'runId',run_id,'attemptId',attempt,'lastSuccessAt',last_success,'failures',failures)) ORDER BY overdue DESC,at NULLS FIRST,id) FILTER(WHERE rank<=10),'[]') samples
      FROM ranked GROUP BY stage`)
  ).rows;
  const enterprise = (
    await store.query(
      `WITH work AS (
    SELECT 'run_admission' stage,a.agent_id::text id,NULL::text run_id,a.owner,a.requested_at at,NULL::text last_success,a.failures,false blocked FROM lux_run_admissions a
    UNION ALL SELECT 'audit_stream',s.owner,NULL,s.owner,COALESCE((SELECT a.created_at FROM lux_workspace_audit a WHERE a.owner=s.owner AND a.id>s.cursor ORDER BY a.id LIMIT 1),s.paused_at),s.delivered_at::text,s.attempts,s.paused_at IS NOT NULL FROM lux_workspace_audit_streams s WHERE s.paused_at IS NOT NULL OR EXISTS(SELECT 1 FROM lux_workspace_audit a WHERE a.owner=s.owner AND a.id>s.cursor)
    UNION ALL SELECT 'data_erasure',d.id::text,d.run_id::text,d.owner,d.created_at,d.completed_at::text,d.attempts,d.state='blocked' FROM lux_run_data_deletions d WHERE d.state<>'complete'
    UNION ALL SELECT 'private_connector',c.id::text,NULL,c.owner,COALESCE(c.heartbeat_at,c.created_at),c.heartbeat_at::text,0,(c.revoked_at IS NOT NULL OR (c.heartbeat_at IS NOT NULL AND (c.reported_image IS DISTINCT FROM c.image OR c.protocol IS DISTINCT FROM $1))) FROM lux_connectors c WHERE EXISTS(SELECT 1 FROM lux_jobs j WHERE j.connector_id=c.id AND j.state<>'retired')
    ), assessed AS (SELECT *,blocked OR failures>=3 OR extract(epoch FROM now()-at)>CASE stage WHEN 'run_admission' THEN 1800 WHEN 'private_connector' THEN 180 ELSE 900 END overdue FROM work), ranked AS (SELECT *,row_number() OVER(PARTITION BY stage ORDER BY overdue DESC,at,id) rank FROM assessed)
    SELECT stage,count(*)::int pending,count(*) FILTER(WHERE overdue)::int overdue,COALESCE(max(GREATEST(0,extract(epoch FROM now()-at))),0)::float8 oldest_age_seconds,
    COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',id,'runId',run_id,'owner',owner,'lastSuccessAt',last_success,'failures',failures)) ORDER BY overdue DESC,at,id) FILTER(WHERE rank<=10),'[]') samples FROM ranked GROUP BY stage`,
      [WORKER_PROTOCOL],
    )
  ).rows;
  rows.push(...enterprise);
  const recovery: Partial<Record<Stage, { action: string; command: string }>> =
    {
      run_failures: {
        action:
          "List the affected runs and their reasons. The same reason across several accounts points at Lux or its model provider.",
        command: "lux api GET '/operator/runs?problems=true'",
      },
      run_admission: {
        action:
          "Inspect the queued agent and capacity. Cancel an unwanted start; request a new start after correcting its error.",
        command: "lux api DELETE /agents/{id}/queued-start",
      },
      audit_stream: {
        action:
          "Check the receiver, then save its destination and secret again to resume delivery. Receivers must deduplicate audit IDs.",
        command: "lux api GET /workspace/audit/stream",
      },
      data_erasure: {
        action:
          "Inspect cleanup and provider access before retrying a blocked deletion. Retrying preserves confirmed progress.",
        command:
          "lux api POST /workspace/data/deletions/{id}/retry --data '{}'",
      },
      private_connector: {
        action:
          "Restore the original customer host and approved image, then run one reconciliation. An offline host cannot confirm removal. Stop the affected run or revoke the connector if it must not execute.",
        command:
          "lux connector run --config /private/path/connector.json --once",
      },
    };
  const backlogs: Backlog[] = (Object.keys(thresholds) as Stage[]).map(
    (stage) => {
      const row = rows.find((item) => item.stage === stage);
      return {
        stage,
        pending: row?.pending || 0,
        overdue: row?.overdue || 0,
        oldestAgeSeconds: Math.round(row?.oldest_age_seconds || 0),
        samples: row?.samples || [],
        ...(recovery[stage] ? { recovery: recovery[stage] } : {}),
      };
    },
  );
  const reconciliation = {
    lastStartedAt: clock?.started_at?.toISOString() || null,
    lastCompletedAt: clock?.completed_at?.toISOString() || null,
    idleUntil: clock?.idle_until?.toISOString() || null,
    failures: clock?.failures || 0,
  };
  // An idle cron completes no ticks until its idle time ends.
  const lastExpected = Math.max(
    clock?.completed_at?.getTime() || 0,
    clock?.completed_at ? clock?.idle_until?.getTime() || 0 : 0,
  );
  const current =
    clock?.completed_at &&
    Date.now() - lastExpected <= 180000 &&
    !reconciliation.failures;
  return {
    status:
      current && backlogs.every((item) => !item.overdue)
        ? ("healthy" as const)
        : ("degraded" as const),
    reconciliation,
    backlogs,
  };
}

export async function readOperationalHealth(
  store: PostgresStore,
  access?: { owner: string; scopes: string[] },
) {
  await requireOperator(store, "read");
  ensure(
    !access ||
      (access.owner === store.owner && access.scopes.includes("observe")),
    "An observe scope is required.",
    403,
  );
  return { ...(await operationalHealth(store)), monitoring: monitoringSetup() };
}
