import { feedbackDueSql, refreshFeedback } from "./benchmark-feedback.ts";
import { refreshOutcomes, outcomeDueSql } from "./outcome-refresh.ts";
import { RUN_PROBLEM_ALERT, recentRunProblemSql } from "./run-problems.ts";
import { checkProjectCostAlerts } from "./project-allowances.ts";
import { processRunDataDeletions } from "./run-data-deletions.ts";
import { deliverAuditStreams, pruneWorkspaceAudit } from "./workspace-audit.ts";
import { pruneIdentityChecks } from "./workspace-identity-checks.ts";
import { enqueueAutomaticVerification } from "./verification-dispatch.ts";
import {
  runFollowUpBatch,
  withAutomationDispatch,
  runScheduleBatch,
} from "./automation-grants.ts";
import {
  retryDeployments,
  productionCheckDueSql,
} from "./github-deployments.ts";
import { settleFixRequests } from "./fix-request.ts";
import { advancePreviewChecks, previewCheckDueSql } from "./preview-checks.ts";
import { reportFixCheckToLinear } from "./linear-sync.ts";
import { recordReconciliation } from "./operation-backlog.ts";
import { log, loggedErrors, withLogContext } from "./operational-logs.ts";
import { observe } from "./observability.ts";
import {
  enqueueAutomaticRepairs,
  enqueueRepairFeedback,
} from "./repair-dispatch.ts";
import {
  settleStuckRepair,
  stuckRepair,
  stuckRepairDueAt,
} from "./repair-settle.ts";
import {
  closeFormerQueues,
  endFormerCredentials,
  leaveFormerWorkspaces,
  removeFormerQueueMembers,
  stopFormerWork,
} from "./local-accounts.ts";
import { removeOldRequestCounts } from "./request-rates.ts";
import { runCostLimit } from "./run-limits.ts";
import {
  captureScheduleWaits,
  recentMissSql,
  scheduleQueueEnabled,
} from "./schedule-waits.ts";
import { settleReservation } from "./account-allowances.ts";
import { recordModelUsage, runCost } from "./costs.ts";
import { database, PostgresStore, requireRuntimeDatabase } from "./postgres.ts";
import { withDatabaseClient } from "./database-client.ts";
import { workerHost } from "./worker-host.ts";
import { ConnectorHost } from "./connector-host.ts";
import type { WorkerHost, WorkerMachine } from "./worker-host.ts";
import { modelProvider } from "./models.ts";
import { AgentsAPI } from "./provider.ts";
import {
  activeRunCountSql,
  endScheduleWait,
  enqueueScheduled,
  scheduleWaitEnded,
} from "./hosted-runs.ts";
import { DEFAULT_ACCOUNT_LIMITS, DEFAULT_PLATFORM_LIMITS } from "./pricing.ts";
import { PLATFORM_OWNER } from "./platform-limits.ts";
import { HOSTED_RUN_COUNT_SQL } from "./hosted-capacity.ts";
import { processRunAdmissions } from "./run-admission.ts";
import { ACTIVE, ensure, UserError, type Agent, type Run } from "./domain.ts";
import { APIError } from "openai";
import { cleanupTest } from "./customer-lifecycle.ts";
import { removeOldRequestReceipts } from "./customer-requests.ts";
import { removeOldActionApprovals } from "./action-approvals.ts";
import {
  accountProvider,
  ERASABLE_DELETED_ACCOUNT,
  eraseDeletedAccountKey,
} from "./account-openai.ts";
import { deliverPrepaidUsage, settlePrepaid } from "./prepaid.ts";
import { deliverProjectIssues } from "./issue-dispatch.ts";
import { deliverPendingWebhooks } from "./outgoing-webhook.ts";
import { checkCostAlerts } from "./cost-alerts.ts";
import { deliverDiscordRunThreads } from "./discord-run-threads.ts";
import { deliverSlackRunThreads } from "./slack-run-threads.ts";
import {
  cleanupPending,
  deleteExpiredEvidence,
  evidenceExpiresAt,
  evidenceRun,
  expiredRun,
  sweepExpiredEvidence,
} from "./evidence-retention.ts";
import { sendableDeliveries } from "./outgoing-webhook.ts";
import { auditStreamWaiting } from "./workspace-audit.ts";
import { NATIVE_RUN_SQL } from "./native-execution.ts";
import { asBookkeeping, changedRows } from "./dispatch-pacing.ts";
import { dispatchVanilla } from "./vanilla.ts";
import { localRuntime } from "./runtime.ts";
import { unseal } from "./secrets.ts";
import { runLimits } from "./run-limits.ts";
import { terminalRun, runFinished } from "./run-transitions.ts";
import { eachOwnerTogether } from "./settled.ts";

export function workerExitMessage(machine?: WorkerMachine | null) {
  const exit = machine?.events?.find((event) => event.type === "exit")?.request
    ?.exit_event;
  return exit?.exit_code === undefined
    ? "Worker ended before completion. Review saved evidence and outstanding cleanup. No failed operation was repeated."
    : `Worker process exited before completion with code ${exit.exit_code}${exit.signal !== undefined && exit.signal >= 0 ? ` and signal ${exit.signal}` : ""}. Review saved evidence and outstanding cleanup. No failed operation was repeated.`;
}

export function retirementError(
  state: string,
  error: string | null,
  machine?: WorkerMachine | null,
) {
  return (
    error ||
    (state === "completed" || state === "stopped"
      ? null
      : workerExitMessage(machine))
  );
}

async function removeSettledRpc(store: PostgresStore, runId: string) {
  await store.query(
    "DELETE FROM lux_rpc WHERE run_id=$1 AND state IN ('done','rejected')",
    [runId],
  );
}

async function refreshPrepaidUsage(
  store: PostgresStore,
  run: Run,
  injectedAPI?: AgentsAPI,
) {
  const pending = await store.query(
    `SELECT s.session_id,s.attempt_id,s.phase FROM lux_sessions s
     LEFT JOIN lux_model_usage u ON u.owner=s.owner AND u.run_id=s.run_id
       AND u.session_id=s.session_id AND u.turn_id='__session__'
     WHERE s.owner=$1 AND s.run_id=$2 AND s.closed
       AND u.state IS DISTINCT FROM 'estimated'
     ORDER BY u.updated_at NULLS FIRST LIMIT 1`,
    [store.owner, run.id],
  );
  for (const row of pending.rows) {
    const record = (
      status: string,
      usage: Parameters<typeof recordModelUsage>[6],
    ) =>
      recordModelUsage(
        store,
        run,
        row.attempt_id,
        row.session_id,
        "__session__",
        status,
        usage,
        row.phase || run.phase,
      );
    // Rotate failed reads too, so an unavailable account cannot block refunds.
    await record("idle", null);
    const api = injectedAPI || (await accountProvider(store, true, run));
    const session = await api.retrieve(row.session_id, false);
    ensure(
      session.id === row.session_id,
      "Provider session does not match.",
      502,
    );
    await record(session.status, session.usage);
  }
}

const automationEligibility = {
  verification:
    "data#>>'{verificationSettings,enabled}'='true' AND coalesce((data->>'verificationReservedCents')::int,0)<(data#>>'{verificationSettings,totalBudgetCents}')::int",
  repair: "data->'repairSettings'->>'enabled'='true'",
};

// Selects up to `limit` rows of `rows`, starting at a position that moves each
// tick, so failing rows cannot keep others from being reached. With more rows
// than the limit, each tick starts `limit` rows further on, so every row is
// selected within ceil(rows / limit) ticks. Otherwise every row is selected,
// and the first row changes each tick. `rows` must not use query parameters.
async function rotatingSelection(
  rows: string,
  order: string,
  tick: number,
  limit: number,
) {
  const result = await database().query(
    `SELECT * FROM (
       SELECT eligible.*, row_number() OVER (ORDER BY ${order}) - 1 AS rotation_position,
         count(*) OVER () AS rotation_total
       FROM (${rows}) eligible
     ) ranked
     ORDER BY (rotation_position - CASE WHEN rotation_total > $2
         THEN ($1::bigint * $2::bigint) % rotation_total
         ELSE $1::bigint % rotation_total END + rotation_total) % rotation_total
     LIMIT $2`,
    [tick, limit],
  );
  return result.rows;
}

// Rank the schedules that are ready within their workspace. These are only
// hints for whose turn it is. Admission rechecks every limit under lock.
const scheduleQueuesSql = (ready: string) => `WITH due AS (
   SELECT owner,id,sequence,data->>'projectId' AS project_id,data ? 'automationId' AS delegated,
     data->>'branch' AS branch,
     NOT data ?| array['nativeRegression','regression'] AS investigation,
     data->>'execution' IS DISTINCT FROM 'local_worker' AS hosted,
     (data->>'nextRunAt')::bigint AS due,
     (data->>'scheduleWaitingSince')::bigint AS waiting,
     data->>'scheduleBranchRetryAt'=data->>'nextRunAt' AS branch_wait,
     data ?| array['cronExpression','maxScheduledRuns','scheduleEndAt'] AS timed
   FROM lux_records
   WHERE kind='agent' AND data->>'archivedAt' IS NULL
     AND ((data->>'intervalMinutes')::int>0 OR data ? 'cronExpression')
     AND ${ready}
 ), unfinished AS MATERIALIZED (
   -- Use lux_runs_unfinished once for both workspace slots and branches.
   SELECT owner,kind,data FROM lux_records WHERE kind='run'
     AND data->>'state' NOT IN ('completed','stopped','failed')
 ), workspaces AS MATERIALIZED (
   SELECT w.owner,least(coalesce(l.concurrent_runs,$4),coalesce(a.concurrent_runs,$4))
     - (${activeRunCountSql("w.owner", "unfinished")}) AS slots
   FROM (SELECT DISTINCT owner FROM due) w
   LEFT JOIN lux_limits l USING(owner) LEFT JOIN lux_allowances a USING(owner)
 ), projects AS (
   SELECT p.owner,p.project_id,p.concurrent_runs-count(r.run_id) AS free
   FROM lux_project_limits p
   JOIN (SELECT DISTINCT owner,project_id FROM due) d USING(owner,project_id)
   LEFT JOIN (lux_reservations r JOIN lux_run_attribution a USING(owner,run_id))
     ON a.owner=p.owner AND a.project_id=p.project_id AND r.settled_at IS NULL
   WHERE p.concurrent_runs IS NOT NULL
   GROUP BY p.owner,p.project_id,p.concurrent_runs
 ), platform AS MATERIALIZED (
   SELECT coalesce((SELECT concurrent_runs FROM lux_platform_limits WHERE owner=$5),$3)
     - (${HOSTED_RUN_COUNT_SQL}) AS hosted_free
 ), targets AS (
   SELECT d.*,lower(p.data->>'origin') AS repository
   FROM due d LEFT JOIN lux_records p ON d.investigation AND p.owner=d.owner
     AND p.kind='project' AND p.id=d.project_id::uuid
     AND p.data->>'origin' ~ '^https://github[.]com/[^/]+/[^/]+$'
     AND NOT p.data ? 'privateRepository'
 ), reading AS MATERIALIZED (
   -- Read each active snapshot once. Joining targets here can make
   -- PostgreSQL unpack every snapshot again for every due repository.
   SELECT owner,lower(r.data#>>'{snapshot,project,origin}') AS repository,array_agg(coalesce(
     r.data#>>'{snapshot,agent,branch}',nullif(r.data#>>'{investigation,branch}','HEAD'),''
   )) AS names
   FROM unfinished r
   WHERE r.data->>'state'=ANY($6::text[])
     AND NOT (r.data->>'state'='blocked' AND r.data->>'completedAt' IS NOT NULL)
     AND r.data#>'{snapshot,project,privateRepository}' IS NULL
     AND NOT r.data ?| array['nativeCheck','fixCheck','repair']
     AND NOT (r.data#>'{snapshot,agent}') ?| array['nativeRegression','regression']
   GROUP BY owner,repository
 ), branches AS (
   -- Keep one candidate per branch. A default may have changed, so
   -- check it in due order without counting on it to use a free slot.
   SELECT t.*,branch IS NULL AND names IS NOT NULL AS uncertain,
     repository IS NOT NULL AND (
       row_number() OVER (PARTITION BY owner,repository,branch ORDER BY coalesce(waiting,due),sequence)>1
       OR coalesce(''=ANY(names) OR branch=ANY(names),false)
     ) AS branch_busy
   FROM targets t LEFT JOIN reading USING(owner,repository)
 ), candidates AS (
   SELECT branches.*,coalesce(free<=0,false) AS project_saturated,
     branch_busy OR coalesce(count(*) FILTER (WHERE NOT uncertain) OVER (
     PARTITION BY owner,project_id,hosted ORDER BY branch_busy,coalesce(waiting,due),sequence
   )+uncertain::int>free,false) AS project_full
   FROM branches LEFT JOIN projects USING(owner,project_id)
 ), capacity AS (
   -- Separate limits already reached from slots that earlier rows
   -- might use. Only the former can safely skip a start opportunity.
   SELECT candidates.*,slots,
     slots<=0 OR project_saturated OR (hosted AND hosted_free<=0) AS saturated,
     project_full OR (hosted AND count(*) FILTER (WHERE NOT uncertain) OVER (
       PARTITION BY owner,hosted ORDER BY project_full,coalesce(waiting,due),sequence
     )+uncertain::int>hosted_free) AS blocked
   FROM candidates JOIN workspaces USING(owner) CROSS JOIN platform
 ), queues AS (
   SELECT *,row_number() OVER queue AS place,
     count(*) FILTER (WHERE NOT uncertain) OVER queue + uncertain::int AS slot
   FROM capacity
   WINDOW queue AS (PARTITION BY owner ORDER BY blocked,coalesce(waiting,due),sequence)
 )`;

// What decides when a schedule runs. The rest of an agent can be large.
const SCHEDULE_FIELDS = [
  "intervalMinutes",
  "cronExpression",
  "scheduleTimeZone",
  "scheduleWindow",
  "scheduleStartAt",
  "scheduleEndAt",
  "maxScheduledRuns",
  "maxScheduledMinutes",
  "maxScheduledCostCents",
  "maxMinutes",
  "maxCostCents",
  "nextRunAt",
  "scheduleWaitingSince",
  "scheduleBranchRetryAt",
  "lastScheduledRunAt",
  "scheduledMonth",
  "scheduledRuns",
  "scheduledRunsTotal",
  "scheduledReservedMinutes",
  "scheduledCostCapacityCents",
];
// Skip the times whose wait is over before they use up turns. A short schedule
// then has its next time on record while that one can still start.
async function endScheduleWaits(captured: number, deadline: number) {
  const { rows } = await database().query<{
    owner: string;
    id: string;
    observed: string;
    agent: Agent;
  }>(
    `SELECT w.owner,w.agent_id AS id,w.observed_since AS observed,
       (SELECT jsonb_object_agg(key,value) FROM jsonb_each(a.data) WHERE key=ANY($2)) AS agent
     FROM lux_schedule_waits w JOIN lux_records a
       ON a.owner=w.owner AND a.kind='agent' AND a.id=w.agent_id
     WHERE w.checked_at=$1`,
    [captured, SCHEDULE_FIELDS],
  );
  await runFollowUpBatch(
    rows.filter((row) =>
      scheduleWaitEnded(row.agent, Number(row.observed), captured),
    ),
    deadline,
    async ({ owner, id }) => {
      if (Date.now() > deadline) return;
      await endScheduleWait(new PostgresStore(owner), id, captured).catch(
        (error) =>
          withLogContext({ owner }, () =>
            log.error("An ended wait needs another attempt.", id, error),
          ),
      );
    },
  );
}

// Start what this tick recorded and has room for.
export async function runScheduleQueue(captured: number, started = Date.now()) {
  await endScheduleWaits(captured, started + 3000).catch((error) =>
    log.error("Ended waits need another attempt.", error),
  );
  const rows = await queuedSchedules(captured);
  // A slow GitHub response can cost this batch at most one second.
  const signal = AbortSignal.timeout(1000);
  const served = new Set<string>();
  const failed = new Set<string>();
  let platformFull = false;
  let hostedTurns: Promise<unknown> = Promise.resolve();
  const start = async ({ owner, id, turn }: (typeof rows)[number]) => {
    const store = new PostgresStore(owner);
    const result = await enqueueScheduled(
      store,
      id,
      false,
      signal,
      captured,
    ).catch((error) => {
      // A failure leaves this schedule due for the next dispatch.
      failed.add(owner);
      withLogContext({ owner }, () =>
        log.error("A scheduled start needs another attempt.", id, error),
      );
    });
    if (result === "full") platformFull = true;
    else if (turn) served.add(owner);
  };
  // Leave the last second before the admission deadline for waiting starts.
  await runScheduleBatch(rows, started + 9000, (row) => {
    if (!row.hosted) return start(row);
    // Starts run side by side. One that counts on a place left over by an
    // earlier schedule lets those go first, or it could pass them every minute.
    const attempt = row.spare
      ? hostedTurns.then(() =>
          row.turn && platformFull ? undefined : start(row),
        )
      : start(row);
    if (row.turn) hostedTurns = Promise.all([hostedTurns, attempt]);
    return attempt;
  });
  // Mark all waits of a workspace, because the one that started leaves the
  // queue. Without a hosted place there was no turn, so its place stays. Each
  // turn is later than the one before, or the last in line could lose a draw
  // against a workspace that went first. Failures go last and draw, or the same
  // few broken directories would use up the lookups of every dispatch.
  const places = new Map(
    rows.map(({ owner }, i) => [
      owner,
      failed.has(owner) ? rows.length + Math.random() : i,
    ]),
  );
  const turns = [...served].sort((a, b) => places.get(a)! - places.get(b)!);
  await database().query(
    `UPDATE lux_schedule_waits w SET turn_at=array_position($2,w.owner)
       +greatest($1,(SELECT max(turn_at) FROM lux_schedule_waits)) FROM (
       SELECT owner,agent_id FROM lux_schedule_waits WHERE owner=ANY($2)
       FOR UPDATE SKIP LOCKED) free
     WHERE w.owner=free.owner AND w.agent_id=free.agent_id`,
    [captured, turns],
  );
  return rows;
}

// Give every workspace a turn before any gets a second. The one waiting longest
// since its last turn, or since it joined the queue, goes first. Only schedules
// that this tick recorded take part. Spare checks go to branches whose conflict
// is not confirmed yet, then to those known to be stuck. The former also get a few
// checks of their own, as companies whose directory fails can fill every turn.
export async function queuedSchedules(captured: number) {
  const result = await database().query<{
    owner: string;
    id: string;
    turn: boolean;
    hosted: boolean;
    spare: boolean;
  }>(
    `${scheduleQueuesSql(`(data->>'nextRunAt')::bigint<=$1 AND EXISTS (
       SELECT FROM lux_schedule_waits w
       WHERE w.owner=lux_records.owner AND w.agent_id=lux_records.id AND w.checked_at=$1)`)}, turns AS (
       SELECT owner,max(turn_at) AS last,
         coalesce(max(turn_at),min(observed_since) FILTER (WHERE checked_at=$1)) AS since
       FROM lux_schedule_waits GROUP BY owner
     ), ranked AS (
       SELECT owner,id,hosted,place,CASE WHEN NOT (blocked OR uncertain OR slot>slots) THEN 0
         WHEN (branch_busy OR uncertain) AND branch_wait IS NOT TRUE THEN 1 ELSE 2 END AS kind
       FROM queues
     ), lined AS (
       SELECT r.owner,r.id,kind,hosted,row_number() OVER (PARTITION BY kind ORDER BY
         -- Checks are drawn by lot, or the same failing directories would take
         -- them every time.
         CASE WHEN kind=0 THEN place END,CASE WHEN kind=0 THEN since END,
         CASE WHEN kind=0 THEN last END NULLS FIRST,CASE WHEN kind=0 THEN due_at END,
         md5(r.id||$1::text)) AS line
       FROM ranked r JOIN turns t ON t.owner=r.owner
       JOIN lux_schedule_waits w ON w.owner=r.owner AND w.agent_id=r.id
     ), fitted AS (
       -- Hosted schedules keep their place while the platform is full. Try a few
       -- more than fit, in case some fail, and leave turns for other workers.
       SELECT owner,id,line,hosted,kind<>0 OR ahead>hosted_free AS spare,
         CASE WHEN kind=0 AND hosted AND ahead>hosted_free+10 THEN 2 ELSE kind END AS kind
       FROM (SELECT *,count(*) FILTER (WHERE hosted)
         OVER (PARTITION BY kind ORDER BY line) AS ahead FROM lined) counted CROSS JOIN platform
     ), picks AS (
       SELECT * FROM fitted WHERE kind=1 AND line<=$7
       UNION ALL
       (SELECT * FROM fitted WHERE kind<>1 OR line>$7 ORDER BY kind,line LIMIT $2)
     )
     SELECT owner,id,kind=0 AS turn,hosted,spare FROM picks ORDER BY kind,line`,
    [
      captured,
      20,
      DEFAULT_PLATFORM_LIMITS.concurrentRuns,
      DEFAULT_ACCOUNT_LIMITS.concurrentRuns,
      PLATFORM_OWNER,
      ACTIVE,
      5,
    ],
  );
  return result.rows;
}

// These are selection hints only. Admission rechecks every limit under lock.
// Rank schedules that can use a slot ahead of those blocked by a narrower
// limit. Within that group a retry keeps its original place in the queue.
export async function dueSchedules(tick: number) {
  const result = await database().query<{
    owner: string;
    id: string;
    defer: boolean;
    cycle: string;
    standby: boolean;
    directory: boolean;
  }>(
    `${scheduleQueuesSql("(data->>'nextRunAt')::bigint<=extract(epoch FROM now())*1000")}, ranked AS (
       -- An unresolved default may need a check, but cannot reserve a
       -- start ahead of a branch known to be free.
       SELECT *, NOT uncertain AND NOT branch_busy AND (
         (NOT blocked AND slot<=slots) OR
         (NOT saturated AND waiting IS NULL AND place=min(place)
           FILTER (WHERE waiting IS NULL AND NOT saturated AND NOT uncertain AND NOT branch_busy)
             OVER (PARTITION BY owner))) AS priority
       FROM queues
     ), rotation AS (
       -- $7 is one minute ago. A timed schedule older than that has one
       -- check left before the two-minute cutoff. A branch wait has its
       -- own deadline. Admission checks both deadlines again at start.
       SELECT *,timed AND branch_wait IS NOT TRUE AND due<$7::bigint-60000 AS expired,
         timed AND branch_wait IS NOT TRUE AND due<$7 AS urgent,
         -- Rotate whole workspace queues for starts and individual rows for renewals.
         rank() OVER (PARTITION BY priority ORDER BY owner) - 1 AS start_pos,
         row_number() OVER (PARTITION BY priority ORDER BY owner,place)-1 AS pos,
         count(*) FILTER (WHERE priority) OVER () AS needed,
         count(*) OVER (PARTITION BY priority) AS total,
         CASE WHEN bool_or(timed OR waiting IS NOT NULL) OVER () THEN 1 ELSE 2 END AS visits
       FROM ranked
     ), ranked_batch AS (
       SELECT *, $1::bigint / greatest(1,(needed+$2-1)/$2) AS cycle,
         -- A ready retry gets its last timely check first. Keep expired
         -- times in the normal rotation so admission can advance them.
         row_number() OVER (ORDER BY priority DESC,
           (urgent AND (NOT priority OR (waiting IS NOT NULL AND NOT expired))) DESC,
           CASE WHEN priority THEN (start_pos+$1::bigint*$2) % total
             ELSE (pos+($1::bigint/visits)*greatest(0,$2-needed)) % total END,place) AS position
       FROM rotation
     ), options AS (
       SELECT *,position>$2 AS standby,
         delegated AND EXISTS (
           SELECT FROM lux_workspace_directory d JOIN lux_automation_grants g USING(owner)
           WHERE d.owner=ranked_batch.owner AND d.enabled AND g.agent_id=ranked_batch.id
             AND g.actor NOT LIKE 'service:%'
         ) AS directory
       FROM ranked_batch
       -- A shrinking queue can skip a schedule twice even when the
       -- remaining rows fit in two ticks. Keep a wait-only check available
       -- on its last timely tick, including before its first retry.
       WHERE position<=$2 OR ((saturated OR repository IS NOT NULL) AND branch_wait IS NOT TRUE AND (
         slots<=0 OR total>2*($2-needed) OR urgent
       ))
     ), ordered AS (
       -- Ready schedules already get first choice of start slots. Give
       -- the other schedules first choice of wait-only checks.
       SELECT *,row_number() OVER (
         PARTITION BY standby ORDER BY expired,priority,due,sequence
       ) AS wait_order
       FROM options
     ), selected AS (
       -- Keep the first two waits for normal overflow. Beyond those,
       -- replacements only help if they do not need the failing directory.
       SELECT * FROM ordered
       ORDER BY standby,(directory AND wait_order>2),wait_order
       LIMIT $2*2
     )
     SELECT owner,id,cycle,standby,directory,
       -- An omitted default did not count against the slot above.
       standby OR CASE WHEN uncertain THEN place>row_number() OVER batch
         ELSE slot>count(*) FILTER (WHERE NOT uncertain) OVER batch END AS defer
     FROM selected
     WINDOW batch AS (PARTITION BY owner,standby ORDER BY place)
     ORDER BY standby,CASE WHEN standby THEN wait_order END,owner,place`,
    [
      tick,
      20,
      DEFAULT_PLATFORM_LIMITS.concurrentRuns,
      DEFAULT_ACCOUNT_LIMITS.concurrentRuns,
      PLATFORM_OWNER,
      ACTIVE,
      Date.now() - 60000,
    ],
  );
  // Rotate first use of the directory budget without changing admission order.
  const primary = result.rows.filter((row) => !row.standby);
  const owners = [...new Set(primary.map((row) => row.owner))];
  if (owners.length < 2) return result.rows;
  const first = owners[Number(result.rows[0]!.cycle) % owners.length];
  const index = result.rows.findIndex((row) => row.owner === first);
  return primary
    .slice(index)
    .concat(primary.slice(0, index), result.rows.slice(primary.length));
}

export async function automationOwners(
  stage: keyof typeof automationEligibility,
  tick = Math.floor(Date.now() / 60000),
  limit = 10,
) {
  const rows = await rotatingSelection(
    `SELECT DISTINCT owner FROM lux_records
     WHERE kind='project' AND ${automationEligibility[stage]}`,
    "owner",
    tick,
    limit,
  );
  return rows.map((row) => row.owner as string);
}

const repairOwners = `SELECT DISTINCT owner FROM lux_records WHERE kind='project' AND ${automationEligibility.repair}`;
// The earliest time a tick has timed work: a schedule, a retry, an expiry, or a
// periodic check. now() means work is waiting or running. Work that follows a
// database write is not listed: the write marker starts that tick. Keep each
// branch in step with the selection it mirrors in dispatchCurrent.
// changedSince: the last write the dispatcher may not have seen. Cost checks
// repeat only after a change, because cost changes only when rows change.
export async function nextDispatchDue(changedSince: Date | null) {
  const result = await database().query(
    `WITH clock AS (
      SELECT GREATEST($1::timestamptz,(SELECT changed_at FROM lux_reconciliation_health WHERE id='dispatch')) changed_since
    ), due(at) AS (
      SELECT to_timestamp(min((data->>'nextRunAt')::bigint)/1000.0) FROM lux_records
        WHERE kind='agent' AND data->>'archivedAt' IS NULL AND ((data->>'intervalMinutes')::int>0 OR data ? 'cronExpression')
      UNION ALL SELECT min(due) FROM lux_issue_deliveries WHERE state='pending'
      UNION ALL SELECT min(next_attempt_at) FROM lux_run_admissions
      UNION ALL SELECT min(next_attempt_at) FROM lux_deployment_events WHERE result='pending'
      UNION ALL SELECT now() WHERE
        EXISTS (SELECT 1 FROM lux_jobs WHERE state NOT IN ('retired','blocked'))
        OR EXISTS (SELECT 1 FROM lux_reservations r JOIN lux_jobs j ON j.run_id=r.run_id AND j.attempt_id=r.attempt_id WHERE r.settled_at IS NULL AND j.state='retired')
        OR EXISTS (SELECT 1 FROM lux_records WHERE kind='run' AND ${NATIVE_RUN_SQL} AND data->>'state' IN ('queued','running','pausing','paused','stopping','cleaning'))
        OR EXISTS (SELECT 1 FROM lux_openai_keys k WHERE ${ERASABLE_DELETED_ACCOUNT})
        OR EXISTS (SELECT 1 FROM lux_prepaid_reservations r JOIN lux_records x ON x.owner=r.owner AND x.id=r.run_id AND x.kind='run'
          WHERE r.settled_at IS NULL AND x.data->>'state' IN ('completed','stopped','failed','blocked')
          AND COALESCE((x.data->>'sessionCreating')::boolean,false)=false
          AND NOT EXISTS (SELECT 1 FROM lux_jobs j WHERE j.run_id=r.run_id AND j.state<>'retired')
          AND NOT EXISTS (SELECT 1 FROM lux_sessions s WHERE s.owner=r.owner AND s.run_id=r.run_id AND NOT s.closed))
        -- Rotation reaches at most ten owners a tick.
        OR (SELECT count(DISTINCT owner) FROM lux_records WHERE kind='project' AND ${automationEligibility.verification})>10
        OR (SELECT count(*) FROM (${repairOwners}) o)>10
      UNION ALL SELECT min(next_attempt_at) FROM lux_metronome_usage_events WHERE status='pending'
      UNION ALL SELECT min(CASE WHEN cleanup_requested_at IS NOT NULL THEN now() ELSE expires_at END)
        FROM lux_tests WHERE cleanup_completed_at IS NULL
      UNION ALL SELECT min(GREATEST(${evidenceExpiresAt},s.attempted_at+interval '1 minute'))
        FROM lux_records r LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
        LEFT JOIN lux_evidence_sweeps s ON s.owner=r.owner AND s.run_id=r.id
        WHERE r.kind='run' AND ${cleanupPending} AND s.completed_at IS NULL
        AND (r.data->>'state' IN ('completed','stopped','failed') OR (r.data->>'state'='blocked' AND r.data->>'completedAt' IS NOT NULL))
      UNION ALL SELECT min(e.evidence_cleanup_attempted_at+interval '1 minute')
        FROM lux_records e JOIN lux_records r ON ${evidenceRun} LEFT JOIN lux_evidence_retention p ON p.owner=r.owner
        WHERE e.kind='evidence' AND ${cleanupPending} AND ${expiredRun}
      UNION ALL SELECT min(CASE WHEN checked_at IS NULL THEN now() ELSE checked_at+interval '5 minutes' END)
        FROM lux_cost_alerts, clock WHERE threshold_cents IS NOT NULL
        AND alerted_month IS DISTINCT FROM date_trunc('month',now() AT TIME ZONE 'UTC')::date
        AND (checked_at IS NULL OR checked_at<clock.changed_since)
      UNION ALL SELECT min(CASE WHEN checked_at IS NULL THEN now() ELSE checked_at+interval '5 minutes' END)
        FROM lux_project_limits, clock WHERE threshold_cents IS NOT NULL
        AND alerted_month IS DISTINCT FROM date_trunc('month',now() AT TIME ZONE 'UTC')::date
        AND (checked_at IS NULL OR checked_at<clock.changed_since)
      UNION ALL SELECT min(CASE WHEN d.status='pending' THEN d.next_attempt_at ELSE d.locked_at+interval '2 minutes' END)
        FROM ${sendableDeliveries} AND d.status IN ('pending','sending')
      UNION ALL SELECT min(locked_at+interval '2 minutes') FROM lux_webhook_deliveries WHERE status='sending' AND attempts>=5
      UNION ALL SELECT min(CASE WHEN status='pending' THEN next_attempt_at ELSE locked_at+interval '2 minutes' END)
        FROM lux_discord_run_threads WHERE status IN ('pending','sending')
      UNION ALL SELECT min(CASE WHEN status='pending' THEN next_attempt_at ELSE locked_at+interval '2 minutes' END)
        FROM lux_slack_run_threads WHERE status IN ('pending','sending')
      UNION ALL SELECT min(GREATEST(next_attempt_at,lease_until)) FROM lux_workspace_audit_streams s WHERE ${auditStreamWaiting}
      UNION ALL SELECT min(GREATEST(next_attempt_at,lease_until)) FROM lux_run_data_deletions WHERE state IN ('stopping','deleting')
      -- An alert about failed runs clears when its oldest run is an hour old.
      UNION ALL SELECT min((r.data->>'completedAt')::timestamptz)+interval '${RUN_PROBLEM_ALERT.seconds} seconds' FROM lux_records r
        WHERE ${recentRunProblemSql("r")} HAVING count(*)>=${RUN_PROBLEM_ALERT.runs}
      -- So does one about a schedule that Lux let pass.
      UNION ALL SELECT to_timestamp(min(missed_at)/1000.0)+interval '${RUN_PROBLEM_ALERT.seconds} seconds'
        FROM lux_schedule_waits WHERE missed_at>${recentMissSql}
      -- Change requests on a fix PR are read from GitHub every five minutes.
      UNION ALL SELECT min(to_timestamp(COALESCE((data->>'repairFeedbackCheckedAt')::bigint,0)/1000.0)+interval '5 minutes') FROM (
        SELECT DISTINCT ON (owner,data#>>'{repair,findingId}') data FROM lux_records
        WHERE kind='run' AND data ? 'repair' AND owner IN (${repairOwners})
        ORDER BY owner,data#>>'{repair,findingId}',sequence DESC) latest
        WHERE data ? 'repairResult' AND data#>'{repair,fork}' IS NULL AND (data#>>'{repair,revision}')::int<3 AND data->>'state' IN ('completed','stopped')
      -- A fix that ended while publishing is checked on GitHub.
      UNION ALL SELECT min(${stuckRepairDueAt}) FROM lux_records WHERE ${stuckRepair} AND owner IN (${repairOwners})
      -- Automatic fixes are limited per day; a waiting finding becomes eligible as one ages out.
      UNION ALL SELECT min((r.data->>'createdAt')::timestamptz+interval '1 day') FROM lux_records r
        WHERE r.kind='run' AND r.data ? 'repair' AND r.owner IN (${repairOwners})
        AND (r.data->>'createdAt')::timestamptz>now()-interval '1 day'
        AND EXISTS (SELECT 1 FROM lux_records f WHERE f.owner=r.owner AND f.kind='finding'
          AND f.data->>'status' IN ('confirmed','suspected')
          AND coalesce(f.data->>'duplicateOf','')='' AND coalesce(f.data->>'repairAutoAttemptedAt','')=''
          AND NOT f.data ? 'pullRequest')
      UNION ALL ${outcomeDueSql()}
      UNION ALL ${feedbackDueSql()}
      UNION ALL ${productionCheckDueSql}
      UNION ALL ${previewCheckDueSql}
    ) SELECT min(at) AS at FROM due`,
    [changedSince],
  );
  const at = result.rows[0]?.at as Date | null;
  return at ? at.getTime() : null;
}

export async function dispatch(
  host?: WorkerHost,
  injectedAPI?: AgentsAPI,
  startWork = true,
) {
  return (await dispatchTick(host, injectedAPI, startWork)).result;
}
// The cron also needs to know whether the tick was quiet: it changed nothing,
// logged no error, and finished well within its time budget, so it skipped
// nothing for lack of time.
export async function dispatchTick(
  host?: WorkerHost,
  injectedAPI?: AgentsAPI,
  startWork = true,
) {
  return observe("dispatch", {}, () =>
    dispatchLocked(host, injectedAPI, startWork),
  );
}
async function dispatchLocked(
  host?: WorkerHost,
  injectedAPI?: AgentsAPI,
  startWork = true,
) {
  await requireRuntimeDatabase();
  return withDatabaseClient(database(), async (client) => {
    try {
      // A transaction pins the backend when the database URL uses transaction pooling.
      await client.query("BEGIN");
      // This session sits idle while it holds the lock. If the platform kills
      // the cron at its 75-second limit, release the lock soon after instead
      // of at the role's 120-second default, so only one cron minute is lost.
      await client.query(
        "SET LOCAL idle_in_transaction_session_timeout = '80s'",
      );
      const locked = (
        await client.query(
          "SELECT pg_try_advisory_xact_lock(hashtextextended('lux-dispatch',0)) AS locked",
        )
      ).rows[0].locked;
      if (!locked) return { result: { processed: 0 }, quiet: false };
      // ponytail: one dispatcher at a time; use per-run leases if reconciliation throughput requires it.
      // Read jobs only after acquiring the lock, so old cleanup cannot retire a continuation.
      const health = new PostgresStore("__operations__");
      const errors = loggedErrors();
      // Collect observations before timing admission. A failed capture must
      // leave the rest of dispatch running. The queue then starts nothing.
      const now = Date.now();
      const [, captured] = await Promise.all([
        recordReconciliation(health, "started"),
        startWork &&
          asBookkeeping(() =>
            captureScheduleWaits(database(), now).then(() => now),
          ).catch((error) => {
            log.error("Schedule waits could not be recorded.", error);
          }),
      ]);
      try {
        const rows = changedRows(),
          started = Date.now();
        const result = await withAutomationDispatch(() =>
          dispatchCurrent(host, injectedAPI, startWork, captured || undefined),
        );
        const changed = changedRows() > rows;
        await recordReconciliation(health, "completed", changed);
        return {
          result,
          quiet:
            !changed &&
            loggedErrors() === errors &&
            Date.now() - started < 30000,
        };
      } catch (error) {
        await recordReconciliation(health, "failed");
        throw error;
      }
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

// A provider or GitHub can be slow for one customer, so the others don't wait
// for it. The batch limits how many database connections this holds.
function eachOwner(
  owners: string[],
  deadline: number,
  work: (owner: string) => Promise<void>,
) {
  return runFollowUpBatch(
    owners.map((owner) => ({ owner })),
    deadline,
    async ({ owner }) => {
      if (Date.now() <= deadline) await work(owner);
    },
  );
}

async function dispatchCurrent(
  host?: WorkerHost,
  injectedAPI?: AgentsAPI,
  startWork = true,
  captured?: number,
) {
  const pool = database(),
    started = Date.now();
  let evidenceFinished = false;
  try {
    evidenceFinished = (await deleteExpiredEvidence(20, started + 1000))
      .finished;
    await sweepExpiredEvidence(20, started + 1500);
  } catch (error) {
    log.error("Evidence retention needs another attempt.", error);
  }
  const defaultWorkers = host || (await workerHost());
  // Each cleanup is retried next minute. A failure must not stop the job
  // reconciliation below, which retires silent workers and removes Machines.
  for (const [name, cleanup] of [
    [
      "connection requests",
      () =>
        pool.query(
          "DELETE FROM lux_connection_requests WHERE id IN (SELECT id FROM lux_connection_requests WHERE expires_at<=now() LIMIT 100)",
        ),
    ],
    [
      "agent connections",
      () =>
        pool.query(
          "DELETE FROM lux_agent_connections WHERE id IN (SELECT id FROM lux_agent_connections WHERE expires_at<=now() LIMIT 100)",
        ),
    ],
    [
      "Discord saved commands",
      () =>
        pool.query(
          "DELETE FROM lux_discord_commands WHERE (webhook_id,id) IN (SELECT webhook_id,id FROM lux_discord_commands WHERE created_at<=now()-interval '1 day' LIMIT 100)",
        ),
    ],
    ["request receipts", () => removeOldRequestReceipts(pool)],
    ["request counts", () => removeOldRequestCounts(pool)],
    ["action approvals", () => removeOldActionApprovals(pool)],
    ["removed person's credentials", endFormerCredentials],
    ["removed person's work", stopFormerWork],
    ["company membership", leaveFormerWorkspaces],
    ["findings queue", closeFormerQueues],
    ["findings queue member", removeFormerQueueMembers],
  ] as const)
    try {
      await cleanup();
    } catch (error) {
      log.error(`Expired ${name} cleanup needs another attempt.`, error);
    }
  if (startWork) {
    if (!scheduleQueueEnabled()) {
      const scheduled = await dueSchedules(Math.floor(started / 60000));
      // A slow GitHub response can cost this batch at most one second.
      const signal = AbortSignal.timeout(1000);
      // Leave the last second before the admission deadline for waiting starts.
      await runScheduleBatch(scheduled, started + 9000, async (row) => {
        const store = new PostgresStore(row.owner);
        try {
          await enqueueScheduled(store, row.id, row.defer, signal);
        } catch (error) {
          // A failure leaves this schedule due for the next dispatch.
          withLogContext({ owner: row.owner }, () =>
            log.error(
              "A scheduled start needs another attempt.",
              row.id,
              error,
            ),
          );
        }
      });
    } else if (captured) await runScheduleQueue(captured, started);
    await processRunAdmissions(20, started + 10000);
  }
  if (startWork) {
    const tick = Math.floor(started / 60000);
    const owners = await automationOwners("verification", tick).catch(
      (error) => {
        log.error("Automatic verification owners need another attempt.", error);
        return [];
      },
    );
    await eachOwner(owners, started + 10000, async (owner) => {
      try {
        await enqueueAutomaticVerification(new PostgresStore(owner));
      } catch (error) {
        log.error("Automatic verification admission needs review.", error);
      }
    });
  }
  if (startWork) {
    const tick = Math.floor(started / 60000);
    const owners = await automationOwners("repair", tick).catch((error) => {
      log.error("Automatic repair owners need another attempt.", error);
      return [];
    });
    await eachOwner(owners, started + 10000, async (owner) => {
      try {
        const repairStore = new PostgresStore(owner);
        await settleStuckRepair(repairStore, started + 10000).catch((error) =>
          log.error("A stuck fix needs another check.", error),
        );
        await enqueueAutomaticRepairs(repairStore);
        await enqueueRepairFeedback(repairStore, started + 10000);
      } catch (error) {
        log.error("Automatic fix admission needs review.", error);
      }
    });
  }
  if (startWork)
    await settleFixRequests(20, reportFixCheckToLinear).catch((error) =>
      log.error("Fix request settlement needs another attempt.", error),
    );
  if (startWork)
    await advancePreviewChecks(10, started + 15000).catch((error) =>
      log.error("Preview checks need another attempt.", error),
    );
  const jobs = await rotatingSelection(
    // Live jobs, plus retired jobs whose reservation is still open. Two
    // branches let each use its partial index instead of reading every job.
    `SELECT * FROM lux_jobs WHERE state NOT IN ('retired','blocked')
     UNION ALL
     SELECT j.* FROM lux_reservations r JOIN lux_jobs j ON j.run_id=r.run_id AND j.attempt_id=r.attempt_id
     WHERE r.settled_at IS NULL AND j.state='retired'`,
    "created_at,run_id",
    Math.floor(started / 60000),
    50,
  );
  let processed = 0;
  for (const job of jobs) {
    if (Date.now() - started > 15000) break;
    const store = new PostgresStore(job.owner);
    const workers = job.connector_id
      ? new ConnectorHost(job.connector_id)
      : defaultWorkers;
    try {
      // A missing run fails only this job, not the rest of the tick.
      const run = await store.get("run", job.run_id);
      if (job.state === "retired") {
        await removeSettledRpc(store, run.id);
        await settleReservation(store, run.id, job.attempt_id);
        continue;
      }
      const local = run.execution === "local_worker";
      if (local && !job.connector_id)
        ensure(
          localRuntime(),
          "Local workers require a local Lux instance.",
          503,
        );
      if (
        job.state === "queued" &&
        (!local ||
          runFinished(run) ||
          ["stopping", "cleaning"].includes(run.state))
      ) {
        await store.transaction(async () => {
          const changed = await store.query(
            "UPDATE lux_jobs SET state='retired',token_hash='',token_box='' WHERE run_id=$1 AND attempt_id=$2 AND state='queued' RETURNING run_id",
            [run.id, job.attempt_id],
          );
          if (!changed.rowCount) return;
          await removeSettledRpc(store, run.id);
          if (!terminalRun(run.state)) {
            if (!["stopping", "cleaning"].includes(run.state))
              await store.update("run", run.id, { state: "stopping" });
            await store.update("run", run.id, {
              state: "stopped",
              completedAt: new Date().toISOString(),
              stopReason: local
                ? "Stopped by user"
                : "Worker execution retired. Start a new hosted run.",
            });
          }
          await settleReservation(store, run.id, job.attempt_id);
        });
        continue;
      }
      if (
        !local &&
        ![
          "stopping",
          "cleaning",
          "completed",
          "stopped",
          "failed",
          "blocked",
        ].includes(run.state)
      ) {
        await store.update("run", run.id, {
          state: "stopping",
          stopReason: "Worker execution retired. Cleanup is pending.",
        });
        run.state = "stopping";
      }
      const lastSeen = Math.max(
        new Date(job.heartbeat_at || 0).getTime(),
        new Date(job.rpc_window || 0).getTime(),
        new Date(job.started_at || 0).getTime(),
      );
      if (
        ["launching", "active"].includes(job.state) &&
        job.started_at &&
        lastSeen &&
        Date.now() - lastSeen > 180000 &&
        !runFinished(run)
      ) {
        const retired = await store.transaction(async () => {
          const changed = await store.query(
            "UPDATE lux_jobs SET state='retiring',token_hash='',error='Worker heartbeat expired. Cleanup is pending.' WHERE owner=$1 AND run_id=$2 AND attempt_id=$3 AND state IN ('launching','active') AND GREATEST(COALESCE(heartbeat_at,started_at),rpc_window,started_at)<now()-interval '3 minutes' RETURNING run_id",
            [store.owner, run.id, job.attempt_id],
          );
          if (!changed.rowCount) return false;
          await store.update("run", run.id, {
            state: "stopping",
            stopReason: "Worker heartbeat expired. Cleanup is pending.",
          });
          return true;
        });
        if (retired) {
          job.state = "retiring";
          run.state = "stopping";
        }
      }
      const expired = new Date(job.expires_at).getTime() <= Date.now();
      if (job.connector_id && job.state === "queued" && !expired) continue;
      if (local && job.state === "queued" && !expired) {
        if (!startWork) continue;
        // Persist the launch claim before creating compute. An uncertain response
        // is reconciled by run/attempt metadata, never by repeating creation.
        ensure(
          localRuntime(),
          "Local workers require a local Lux instance.",
          503,
        );
        const claimed = await store.transaction(async () => {
          if (!run.fixCheck) await accountProvider(store, false, run);
          await store.query(
            "SELECT pg_advisory_xact_lock(hashtextextended('lux-global-admission',0))",
          );
          const count = Number(
            (
              await store.query(
                "SELECT count(*)::int AS count FROM lux_jobs WHERE state IN ('launching','active','retiring')",
              )
            ).rows[0]!.count,
          );
          const cap = Number(process.env.LUX_MAX_MACHINES || 1);
          ensure(
            Number.isInteger(cap) && cap > 0 && cap <= 100,
            "Invalid machine limit.",
            503,
          );
          if (count >= cap) return false;
          const result = await store.query(
            "UPDATE lux_jobs SET state='launching',started_at=now() WHERE run_id=$1 AND attempt_id=$2 AND state='queued' RETURNING run_id",
            [run.id, job.attempt_id],
          );
          if (!result.rowCount) return false;
          job.expires_at = new Date(
            Date.now() + (runLimits(run).minutes + 10) * 60000,
          );
          await store.query(
            "UPDATE lux_jobs SET expires_at=$2 WHERE run_id=$1",
            [run.id, job.expires_at],
          );
          await store.update("run", run.id, {
            deadline: Date.now() + runLimits(run).minutes * 60000,
          });
          return true;
        });
        if (!claimed) continue;
        // Never retry creation after an uncertain response. Reconcile by metadata.
        const machine = await observe(
          "worker.create",
          { runId: run.id, attemptId: job.attempt_id },
          () =>
            workers.create(
              run.id,
              job.attempt_id,
              unseal(job.token_box, run.id),
              new Date(job.expires_at).getTime(),
            ),
        );
        await store.query(
          "UPDATE lux_jobs SET machine_id=$2,state='active' WHERE run_id=$1",
          [run.id, machine.id],
        );
        await store.query(
          "UPDATE lux_reservations SET machine_id=$3,machine_started_at=COALESCE(machine_started_at,now()) WHERE owner=$1 AND attempt_id=$2",
          [job.owner, job.attempt_id, machine.id],
        );
        processed++;
        continue;
      }
      {
        let machine = job.machine_id
          ? await observe(
              "worker.inspect",
              {
                runId: run.id,
                attemptId: job.attempt_id,
                machineId: job.machine_id,
              },
              () => workers.get(job.machine_id),
            )
          : (await workers.list()).find(
              (m) =>
                m.config.metadata?.lux_run === run.id &&
                m.config.metadata.lux_attempt === job.attempt_id,
            );
        if (machine && !job.machine_id) {
          await store.query(
            "UPDATE lux_jobs SET machine_id=$2,state='active' WHERE run_id=$1",
            [run.id, machine.id],
          );
        }
        if (machine?.state === "started")
          await store.query(
            `UPDATE lux_reservations SET machine_id=COALESCE(machine_id,$3),
              machine_started_at=COALESCE(machine_started_at,now())
             WHERE owner=$1 AND attempt_id=$2`,
            [job.owner, job.attempt_id, machine.id],
          );
        const costLimitCents = runCostLimit(run);
        if (
          machine &&
          costLimitCents &&
          ["running", "verifying", "paused", "pausing", "blocked"].includes(
            run.state,
          )
        ) {
          const cost = await runCost(store, run);
          if (
            cost.workerAttempts.some(
              (attempt) => attempt.estimatedMicros === null,
            ) ||
            cost.totalEstimatedMicros >= costLimitCents * 10000
          ) {
            await store.update("run", run.id, {
              state: "stopping",
              stopReason: "Projected cost limit reached",
            });
            await store.event(
              run.id,
              "Projected cost limit reached. Worker cleanup is pending.",
            );
            run.state = "stopping";
          }
        }
        const ended = runFinished(run);
        const failed =
          machine?.state === "stopped" || machine?.state === "destroyed";
        if (expired || ended || failed || job.state === "retiring") {
          await store.query(
            "UPDATE lux_jobs SET state='retiring',token_hash='' WHERE run_id=$1",
            [run.id],
          );
          // Remove compute before any model request can delay this invocation.
          if (machine)
            await observe(
              "worker.destroy",
              {
                runId: run.id,
                attemptId: job.attempt_id,
                machineId: machine.id,
              },
              () => workers.destroy(machine, run.id, job.attempt_id),
            );
          if (machine)
            await store.query(
              `UPDATE lux_reservations SET machine_stopped_at=COALESCE(machine_stopped_at,now())
               WHERE owner=$1 AND attempt_id=$2`,
              [job.owner, job.attempt_id],
            );
          if (machine || job.machine_id || !job.started_at)
            await store.query(
              "UPDATE lux_jobs SET compute_stopped_at=COALESCE(compute_stopped_at,now()) WHERE run_id=$1 AND attempt_id=$2",
              [run.id, job.attempt_id],
            );
          // Resolve the owner's key only after compute removal. Missing keys
          // must never prevent worker destruction or select a platform key.
          const claude = modelProvider(run.model) === "anthropic";
          let api: AgentsAPI | undefined = injectedAPI;
          let providerStopped = true;
          let stopFailure: unknown;
          const sessions = [
            run.sessionId,
            run.explorerSessionId,
            ...run.verifierSessionIds,
            ...(
              await store.query(
                "SELECT session_id FROM lux_sessions WHERE run_id=$1 AND owner=$2 AND NOT closed",
                [run.id, job.owner],
              )
            ).rows.map((row) => row.session_id as string),
          ];
          if (run.sessionCreating) {
            try {
              const recovered = run.sessionAttempt
                ? await (api ||= await accountProvider(
                    store,
                    true,
                    run,
                  )).findAttempt(run.sessionAttempt, Date.parse(run.createdAt))
                : undefined;
              if (recovered) {
                sessions.push(recovered.id);
                await store.update("run", run.id, {
                  sessionId: recovered.id,
                  sessionCreating: false,
                });
              } else providerStopped = false;
            } catch (error) {
              stopFailure = error;
              providerStopped = false;
            }
          }
          for (const id of new Set(sessions.filter((v): v is string => !!v))) {
            const closed = await store.query(
              "SELECT session_id FROM lux_sessions WHERE run_id=$1 AND session_id=$2 AND closed",
              [run.id, id],
            );
            if (closed.rowCount) continue;
            if (Date.now() - started > 40000) {
              providerStopped = false;
              break;
            }
            let stopped = false;
            try {
              api ||= await accountProvider(store, true, run);
              await api.cancel(id);
              const session = await api.retrieve(id);
              const ownerSession = (
                await store.query(
                  "SELECT attempt_id,phase FROM lux_sessions WHERE owner=$1 AND run_id=$2 AND session_id=$3",
                  [job.owner, run.id, id],
                )
              ).rows[0];
              if (ownerSession)
                await recordModelUsage(
                  store,
                  run,
                  ownerSession.attempt_id || job.attempt_id,
                  id,
                  "__session__",
                  session.status,
                  session.usage,
                  ownerSession.phase || run.phase,
                );
              stopped = ["idle", "failed"].includes(session.status);
              if (stopped) await api.observe?.(session, true);
              if (stopped && (claude || run.billing?.usageVersion))
                await api.delete(id);
            } catch (error) {
              stopped = error instanceof APIError && error.status === 404;
              if (!stopped) stopFailure = error;
            }
            if (stopped)
              await store.query(
                "INSERT INTO lux_sessions(session_id,run_id,owner,closed) VALUES($1,$2,$3,true) ON CONFLICT(session_id) DO UPDATE SET closed=true WHERE lux_sessions.run_id=EXCLUDED.run_id AND lux_sessions.owner=EXCLUDED.owner",
                [id, run.id, job.owner],
              );
            else providerStopped = false;
          }
          if (
            !machine &&
            !job.machine_id &&
            job.started_at &&
            job.connector_machine_state !== "destroyed"
          ) {
            await store.query(
              "UPDATE lux_jobs SET error='Creation remains uncertain. Operator review is required; reconciliation will continue.' WHERE run_id=$1",
              [run.id],
            );
            await store.update("run", run.id, {
              state: "blocked",
              error:
                "Worker creation remains uncertain. Reconciliation will continue; no replacement will be launched.",
            });
            continue;
          }
          if (!providerStopped)
            throw new UserError(
              "Provider cancellation remains unconfirmed.",
              502,
              { cause: stopFailure },
            );
          // Each Claude session can own a different attempt. Only release
          // their resources once every session is gone, including on retries.
          if (claude) {
            const attempts = await store.query(
              "SELECT DISTINCT attempt_id FROM lux_provider_resources WHERE owner=$1 AND run_id=$2 AND NOT closed",
              [store.owner, run.id],
            );
            for (const { attempt_id } of attempts.rows) {
              const provider = await accountProvider(store, true, {
                ...run,
                sessionAttempt: attempt_id,
              });
              await provider.cleanupAttempt();
            }
          }
          await store.transaction(async () => {
            const workerError = retirementError(run.state, job.error, machine);
            const changed = await store.query(
              "UPDATE lux_jobs SET state='retired',error=$3,token_box='' WHERE run_id=$1 AND attempt_id=$2 RETURNING run_id",
              [run.id, job.attempt_id, workerError],
            );
            if (!changed.rowCount) return;
            await removeSettledRpc(store, run.id);
            await settleReservation(store, run.id, job.attempt_id);
            if (!ended && run.state !== "blocked")
              await store.update("run", run.id, {
                state: "blocked",
                error: workerError ?? workerExitMessage(machine),
              });
            await store.event(run.id, "Worker absence confirmed.");
          });
        } else if (
          !machine &&
          job.started_at &&
          Date.now() - new Date(job.started_at).getTime() > 120000
        ) {
          await store.query(
            "UPDATE lux_jobs SET state='retiring',token_hash='',error='Machine creation outcome requires operator review.' WHERE run_id=$1",
            [run.id],
          );
          await store.update("run", run.id, {
            state: "blocked",
            error:
              "Worker creation could not be confirmed. An operator must reconcile the worker backend before another attempt.",
          });
        }
      }
      processed++;
    } catch (error) {
      withLogContext(
        { owner: job.owner, runId: job.run_id, attemptId: job.attempt_id },
        () => log.error("Worker reconciliation failed", error),
      );
      await store.query(
        "UPDATE lux_jobs SET error='Service operation failed; reconciliation is pending.' WHERE run_id=$1 AND attempt_id=$2",
        [job.run_id, job.attempt_id],
      );
    }
  }
  try {
    // Leave time for billing, alerts, and delivery later in this tick.
    await dispatchVanilla(5, startWork, injectedAPI, started + 30000);
  } catch (error) {
    log.error("Hosted agent dispatch needs another attempt.", error);
  }
  // Each retry waits for GitHub. Workers and hosted agents go first, so a slow
  // answer cannot leave a silent worker running.
  if (startWork)
    await retryDeployments(started + 30000).catch((error) =>
      log.error("Deployment runs need another attempt.", error),
    );
  // Reconcile workers first. Rotate failed test cleanups so one unresolved
  // target cannot prevent other tests from being cleaned up.
  const expiredTests = await pool.query(
    "SELECT owner,id FROM lux_tests WHERE cleanup_completed_at IS NULL AND (expires_at<=now() OR cleanup_requested_at IS NOT NULL) ORDER BY cleanup_attempted_at NULLS FIRST,expires_at LIMIT 1",
  );
  for (const row of expiredTests.rows) {
    await pool.query(
      "UPDATE lux_tests SET cleanup_attempted_at=now() WHERE owner=$1 AND id=$2",
      [row.owner, row.id],
    );
    try {
      await cleanupTest(new PostgresStore(row.owner), row.id);
    } catch (error) {
      log.error("Test cleanup needs another attempt", row.id, error);
    }
  }
  if (!evidenceFinished && Date.now() - started < 30000)
    try {
      await deleteExpiredEvidence(
        100,
        Math.min(Date.now() + 8000, started + 38000),
      );
    } catch (error) {
      log.error("Evidence retention needs another attempt.", error);
    }
  const deleted = await pool.query(
    `SELECT owner FROM lux_openai_keys k WHERE ${ERASABLE_DELETED_ACCOUNT} ORDER BY updated_at,owner LIMIT 20`,
  );
  for (const row of deleted.rows)
    try {
      await eraseDeletedAccountKey(new PostgresStore(row.owner));
    } catch (error) {
      log.error("Deleted account cleanup needs another attempt.", error);
    }
  {
    // Paid work can end while a blocked run still needs customer review.
    const billing = await pool.query(
      `SELECT r.owner,r.run_id FROM lux_prepaid_reservations r
       JOIN lux_records x ON x.owner=r.owner AND x.id=r.run_id AND x.kind='run'
       WHERE r.settled_at IS NULL
         AND x.data->>'state' IN ('completed','stopped','failed','blocked')
         AND COALESCE((x.data->>'sessionCreating')::boolean,false)=false
         AND NOT EXISTS (SELECT 1 FROM lux_jobs j WHERE j.run_id=r.run_id AND j.state<>'retired')
         AND NOT EXISTS (SELECT 1 FROM lux_sessions s WHERE s.owner=r.owner AND s.run_id=r.run_id AND NOT s.closed)
       ORDER BY COALESCE((SELECT max(u.updated_at) FROM lux_model_usage u WHERE u.owner=r.owner AND u.run_id=r.run_id),'epoch'::timestamptz),x.sequence LIMIT 5`,
    );
    // Each run waits for its provider's usage.
    await eachOwnerTogether<{ owner: string; run_id: string }>(
      billing.rows,
      started + 35000,
      async (row) => {
        try {
          const account = new PostgresStore(row.owner);
          const run = await account.get("run", row.run_id);
          await refreshPrepaidUsage(account, run, injectedAPI);
          await settlePrepaid(account, run);
        } catch (error) {
          log.error("Prepaid settlement needs another attempt.", error);
        }
      },
    );
    try {
      await deliverPrepaidUsage(new PostgresStore("__billing__"));
    } catch (error) {
      log.error("Metronome usage delivery needs another attempt.", error);
    }
  }
  if (startWork && Date.now() - started < 20000)
    try {
      await deliverProjectIssues(10, pool, started + 30000);
    } catch (error) {
      log.error("Issue delivery needs another attempt.", error);
    }
  if (startWork && Date.now() - started < 40000)
    try {
      await checkCostAlerts(3, pool, started + 50000);
    } catch (error) {
      log.error("Cost alert check needs another attempt.", error);
    }
  if (startWork && Date.now() - started < 45000)
    try {
      await deliverPendingWebhooks(3, started + 55000);
    } catch (error) {
      log.error("Webhook delivery needs another attempt.", error);
    }
  if (startWork && Date.now() - started < 47000)
    try {
      await deliverAuditStreams(
        5,
        Math.min(started + 52000, Date.now() + 8000),
      );
      await pruneWorkspaceAudit(Math.min(started + 53000, Date.now() + 2000));
      await pruneIdentityChecks();
    } catch (error) {
      log.error("Audit delivery needs another attempt.", error);
    }
  if (startWork && Date.now() - started < 50000)
    try {
      await deliverDiscordRunThreads(3, undefined, Date.now() + 2000);
    } catch (error) {
      log.error("Discord run threads need another attempt.", error);
    }
  if (startWork && Date.now() - started < 50000)
    try {
      await deliverSlackRunThreads(3, undefined, Date.now() + 2000);
    } catch (error) {
      log.error("Slack run threads need another attempt.", error);
    }
  if (Date.now() - started < 47000) {
    try {
      await checkProjectCostAlerts(
        3,
        Math.min(started + 49000, Date.now() + 2000),
      );
    } catch (error) {
      log.error("Project cost alerts need another attempt.", error);
    }
  }
  if (Date.now() - started < 49000)
    try {
      await processRunDataDeletions(
        3,
        Math.min(started + 54000, Date.now() + 5000),
      );
    } catch (error) {
      log.error("Run data deletion needs another attempt.", error);
    }
  if (startWork && Date.now() - started < 49000) {
    const until = Math.min(started + 54000, Date.now() + 5000);
    await Promise.all([
      refreshOutcomes(pool, until).catch(() =>
        log.error("Pull outcomes need another attempt."),
      ),
      refreshFeedback(pool, until).catch(() =>
        log.error("Benchmark feedback needs another attempt."),
      ),
    ]);
  }
  return { processed };
}
