import {
  admissionTransaction,
  defaultInvestigation,
} from "./repository-admission.ts";
import { projectRepository } from "./repository-address.ts";
import { missingIdentitySettings } from "./identity.ts";
import { AdmissionCapacityError } from "./admission-errors.ts";
import { requireProjectAllowance } from "./project-allowances.ts";
import { requireRunNotDeleting } from "./workspace-data.ts";
import { requireWorkspaceRunPolicy } from "./workspace-policy.ts";
import { requireAgentExecution } from "./connectors.ts";
import { recordWorkspaceAudit } from "./workspace-audit-events.ts";
import { isPersonRemoved } from "./account-status.ts";
import { workspaceAutomationAccess } from "./service-accounts.ts";
import {
  AutomationDenied,
  AutomationLookupError,
} from "./automation-grants.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import { prepareVerification } from "./verification.ts";
import { launchDefaults } from "./launch-defaults.ts";
import {
  ProviderKeyRequiredError,
  selectedProviderKey,
} from "./provider-key-storage.ts";
import { currentModel, modelProvider, runModel } from "./models.ts";
import { requireSelectedInputFiles } from "./project-files.ts";
import { runApiTokens } from "./api-credentials.ts";
import { runFinished } from "./run-transitions.ts";
import { log } from "./operational-logs.ts";
import { logFailure } from "./observability.ts";
import { resumeBudgetRun } from "./run-budget.ts";
import {
  hostedRunCount,
  lockHostedAdmission,
  requireHostedCapacity,
  requireHostedPlace,
} from "./hosted-capacity.ts";
export { hostedRunCount };
import { platformLimits, type PlatformLimits } from "./platform-limits.ts";
import {
  nativeExecution,
  NATIVE_RUN_SQL,
  requireHostedPolicy,
  UnsupportedExecutionPolicy,
  type PreviewPreparation,
} from "./native-execution.ts";
import { prepareRepair, repairRequesterId } from "./repair.ts";
import type { RepairRequest } from "./repair.ts";
import {
  MAX_RUN_WAIT_MS,
  SCHEDULE_LATE_MS,
  SCHEDULE_WAIT_MS,
  runCostLimit,
  hasCompleteRunCost,
  hasFixedRunBudget,
} from "./run-limits.ts";
import { runCost } from "./costs.ts";
import { evidenceExpired } from "./evidence-retention.ts";
import {
  accountLimits,
  recordReservation,
  settleReservation,
} from "./account-allowances.ts";
import { randomUUID } from "node:crypto";
import { PostgresStore } from "./postgres.ts";
import { Runner } from "./runner.ts";
import { digest } from "./secrets.ts";
import {
  ensure,
  MODEL,
  redact,
  UserError,
  continuationSchema,
  scopeOverlap,
  runScope,
  agentSchema,
} from "./domain.ts";
import type {
  Agent,
  AgentInput,
  UsageLedger,
  PaymentMethod,
} from "./domain.ts";
import {
  accountProvider,
  checkModelAccess,
  OpenAIKeyError,
} from "./account-openai.ts";
import {
  availableCreditMicros,
  insufficientCredits,
  CREDITS_NEED_HOSTED,
  reservePrepaid,
  selectedPaymentMethod,
  runBillingMode,
} from "./prepaid.ts";
import { fixReview } from "./fix-check.ts";
import {
  nextEligibleScheduleTime,
  nextScheduleTime,
  scheduleDue,
  scheduleCreditsShort,
  scheduleKeyRequired,
  scheduleKeyRefused,
  scheduleStartFailed,
  scheduleEnabled,
  scheduleStopReason,
} from "./schedule.ts";
import { observedSchedule, recordSkippedSchedule } from "./schedule-waits.ts";
import { queueScheduleCompletion } from "./outgoing-webhook.ts";
import { activeLuxTest } from "./self-test.ts";
import { queueLocalWorker } from "./local-worker.ts";
import { reconcileSoon } from "./vanilla.ts";

class AllowanceError extends UserError {
  constructor(message: string) {
    super(message, 429);
  }
}

export async function usageLedger(
  store: PostgresStore,
  saved = accountLimits(store),
): Promise<UsageLedger> {
  const usage = store.query(
    `SELECT to_char(date_trunc('month',now()),'YYYY-MM') AS month,
      COALESCE(u.cents,0) AS committed,
      COALESCE((SELECT sum(reserved_cents)::int FROM lux_reservations WHERE owner=$1
        AND month=date_trunc('month',now() AT TIME ZONE 'UTC')::date AND settled_at IS NULL),0) AS reserved,
      (SELECT count(*)::int FROM lux_jobs WHERE owner=$1 AND state IN ('launching','active','retiring')) AS workers
    FROM (VALUES ($1::text)) AS account(owner)
    LEFT JOIN lux_usage u ON u.owner=account.owner AND u.month=date_trunc('month',now() AT TIME ZONE 'UTC')::date`,
    [store.owner],
  );
  const [
    limits,
    {
      rows: [row],
    },
    activeRuns,
  ] = await Promise.all([saved, usage, activeRunCount(store)]);
  return {
    month: row!.month,
    reservedCents: row!.reserved,
    usedCents: row!.committed - row!.reserved,
    monthlyCents: limits.monthly_cents,
    remainingCents: Math.max(0, limits.monthly_cents - row!.committed),
    activeWorkers: row!.workers,
    activeRuns: Number(activeRuns),
    concurrentRuns: limits.concurrent_runs,
  };
}

// A scheduled run that finds every run slot taken waits for one. The agent keeps
// one wait, so late starts never pile up.
//
// | State   | Event                                  | Next    | Effect          |
// | due     | a slot is free                         | started | one run         |
// | due     | every slot is taken                    | waiting | try again soon  |
// | waiting | every slot is still taken              | waiting | try again soon  |
// | waiting | a slot is free                         | started | one run         |
// | waiting | an hour passed, or the next scheduled  | skipped | next time saved |
// |         | time or the end of allowed hours came  |         |                 |
// Sooner than the dispatcher's next minute, so every tick tries once.
const SCHEDULE_RETRY_MS = 30000;
function waitDeadline(agent: Agent, since: number, limit: number) {
  return Math.min(since + limit, nextScheduleTime(agent, since) ?? Infinity);
}
function scheduleRetry(
  agent: Agent,
  now: number,
  reason: "branch" | "capacity",
) {
  const limit = reason === "branch" ? MAX_RUN_WAIT_MS : SCHEDULE_WAIT_MS;
  const due = agent.nextRunAt!;
  // An edit can leave an older wait behind. It does not count for a new time.
  const since =
    agent.scheduleWaitingSince && due - agent.scheduleWaitingSince <= limit
      ? agent.scheduleWaitingSince
      : due;
  const retry = now + SCHEDULE_RETRY_MS;
  return retry < waitDeadline(agent, since, limit)
    ? {
        nextRunAt: retry,
        scheduleWaitingSince: since,
        scheduleBranchRetryAt: reason === "branch" ? retry : undefined,
      }
    : undefined;
}
const scheduleMissed = "The scheduled time was missed.";
const scheduleConflict = "A matching run was still active.";
const scheduleFull = "No run slot opened in time.";
// Keep internal errors out of the schedule history.
// PostgreSQL gave up on a statement because of a timeout, a deadlock, a
// conflict or missing resources. The same start can work a minute later.
function databaseBusy(error: unknown) {
  return (
    error instanceof Error &&
    "code" in error &&
    /^(57014|55P03|40001|40P01|53...)$/.test(String(error.code))
  );
}
function scheduleFailure(error: unknown) {
  if (error instanceof AdmissionCapacityError) return scheduleFull;
  if (error instanceof ProviderKeyRequiredError)
    return error.refused ? scheduleKeyRefused : scheduleKeyRequired;
  if (error instanceof OpenAIKeyError && error.code.endsWith("_key_invalid"))
    return scheduleKeyRefused;
  if (error instanceof UserError && error.status === 402)
    return scheduleCreditsShort;
  return error instanceof UserError
    ? redact(error.message)
    : scheduleStartFailed;
}

// A time that the schedule queue saw, read under the workspace lock.
interface ScheduleWait {
  observed: number;
  captured: number;
  // When the time was first due, and whether a check has delayed it since.
  due: number;
  checked: boolean;
  branch: boolean;
}
function scheduleWait(
  agent: Agent,
  observed: number,
  captured: number,
): ScheduleWait {
  const next = agent.nextRunAt!;
  const since = agent.scheduleWaitingSince;
  const branch = agent.scheduleBranchRetryAt === next;
  // A retry always comes before its wait ends. A later time comes from an edit
  // that left an older wait behind.
  const checked =
    since !== undefined &&
    since <= next &&
    next <
      waitDeadline(agent, since, branch ? MAX_RUN_WAIT_MS : SCHEDULE_WAIT_MS);
  return {
    observed,
    captured,
    due: checked ? since : next,
    checked,
    branch: checked && branch,
  };
}
// Why a time can no longer start. Every time has two minutes, as the next one
// of a schedule that runs each minute comes sooner than a turn can.
function endedWait(agent: Agent, wait: ScheduleWait) {
  const { due, observed } = wait;
  const now = Date.now();
  if (wait.branch)
    return now >= waitDeadline(agent, due, MAX_RUN_WAIT_MS)
      ? scheduleConflict
      : undefined;
  // A plain interval has no fixed time to miss.
  if (!agent.cronExpression && !agent.maxScheduledRuns && !agent.scheduleEndAt)
    return;
  if (observed - due > SCHEDULE_LATE_MS) return scheduleMissed;
  if (
    now - due > SCHEDULE_LATE_MS &&
    now >= waitDeadline(agent, due, SCHEDULE_WAIT_MS)
  )
    return wait.checked ? scheduleFull : scheduleMissed;
}
// A hint for which waits to end. endScheduleWait reads each one again.
export const scheduleWaitEnded = (
  agent: Agent,
  observed: number,
  captured: number,
) =>
  !scheduleDue(agent) ||
  Boolean(endedWait(agent, scheduleWait(agent, observed, captured)));

async function ownLimitReached(store: PostgresStore, agent: Agent) {
  try {
    await requireWorkspaceCapacity(store);
    await requireProjectAllowance(
      store,
      agent.projectId,
      agent.maxMinutes + 10,
    );
    return false;
  } catch (error) {
    if (error instanceof UserError) return true;
    throw error;
  }
}

async function advanceSchedule(
  store: PostgresStore,
  agent: Agent,
  from: number,
  reason?: string,
) {
  const nextRunAt = nextEligibleScheduleTime(agent, from);
  const updated = await store.update("agent", agent.id, {
    ...(nextRunAt
      ? { nextRunAt }
      : {
          intervalMinutes: 0,
          cronExpression: undefined,
          nextRunAt: undefined,
          scheduleDisabledReason: "Schedule end reached.",
        }),
    scheduleWaitingSince: undefined,
    scheduleBranchRetryAt: undefined,
    ...skipped(agent, reason),
  });
  if (!nextRunAt) await queueScheduleCompletion(store, updated);
}
const skipped = (agent: Agent, reason?: string) =>
  reason
    ? {
        skippedScheduledRuns: (agent.skippedScheduledRuns ?? 0) + 1,
        lastScheduleSkipReason: reason,
      }
    : {};

// Skip one time. A cron time that came due during the wait is next, unless it
// is too old to start on time as well.
async function skipSchedule(
  store: PostgresStore,
  agent: Agent,
  reason: string,
  wait?: ScheduleWait,
  missed = false,
) {
  const now = Date.now();
  await advanceSchedule(
    store,
    agent,
    wait && agent.cronExpression
      ? Math.max(wait.due, now - SCHEDULE_LATE_MS)
      : now,
    reason,
  );
  if (wait) await recordSkippedSchedule(store, agent.id, wait.captured, missed);
}

// Settle a time that its own settings or its wait no longer allow. Returns
// whether it did. None of this needs to know who may start the run.
async function settleSchedule(
  store: PostgresStore,
  agent: Agent,
  wait?: ScheduleWait,
) {
  // A time that was lost while it waited is on record as skipped.
  const lost =
    wait && (wait.checked || wait.observed < wait.captured)
      ? scheduleMissed
      : undefined;
  const stopReason = scheduleStopReason(agent);
  if (stopReason) {
    const completed = await store.update("agent", agent.id, {
      intervalMinutes: 0,
      cronExpression: undefined,
      nextRunAt: undefined,
      scheduleWaitingSince: undefined,
      scheduleBranchRetryAt: undefined,
      scheduleDisabledReason: stopReason,
      ...skipped(agent, lost),
    });
    await queueScheduleCompletion(store, completed);
    return true;
  }
  const now = new Date();
  if (
    agent.scheduledMonth === now.toISOString().slice(0, 7) &&
    (agent.scheduledRuns ?? 0) >= agent.scheduleWindow.maxRunsPerMonth
  ) {
    const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    await advanceSchedule(store, agent, nextMonth - 1, lost);
    return true;
  }
  if (!scheduleDue(agent)) {
    const from = Math.max(
      agent.lastScheduledRunAt ?? 0,
      Date.now() - agent.intervalMinutes * 60000,
    );
    await advanceSchedule(store, agent, from, lost);
    return true;
  }
  const ended = wait && endedWait(agent, wait);
  if (!ended) return false;
  const missed = !wait.branch && !(await ownLimitReached(store, agent));
  await skipSchedule(store, agent, ended, wait, missed);
  return true;
}

async function waitingSchedule(
  store: PostgresStore,
  agentId: string,
  captured: number,
) {
  const agent = await store.get("agent", agentId);
  if (!scheduleEnabled(agent) || !agent.nextRunAt) return;
  const observed = await observedSchedule(store, agentId, captured);
  if (observed) return { agent, wait: scheduleWait(agent, observed, captured) };
}

// Skip a time whose wait is over. This starts nothing, so it needs no turn.
export function endScheduleWait(
  store: PostgresStore,
  agentId: string,
  captured: number,
) {
  return store.transaction(async () => {
    const found = await waitingSchedule(store, agentId, captured);
    if (found) await settleSchedule(store, found.agent, found.wait);
  });
}

// Returns "full" when only a hosted place was missing.
export async function enqueueScheduled(
  store: PostgresStore,
  agentId: string,
  defer = false,
  signal?: AbortSignal,
  // When this tick recorded the waits. Only the schedule queue sets it.
  captured?: number,
): Promise<"full" | void> {
  const lookup = { agentId: defer ? undefined : agentId, signal };
  return admissionTransaction(store, lookup, async () => {
    const saved = await store.get("agent", agentId);
    if (!scheduleEnabled(saved)) {
      if (saved.nextRunAt)
        await store.update("agent", agentId, { nextRunAt: undefined });
      return;
    }
    const next = saved.nextRunAt;
    if (!next || next > Date.now()) return;
    // Without a matching record the time stays due for the next dispatch.
    const observed =
      captured && (await observedSchedule(store, agentId, captured));
    if (captured && !observed) return;
    const wait =
      captured && observed
        ? scheduleWait(saved, observed, captured)
        : undefined;
    const agent =
      wait && !wait.checked
        ? {
            ...saved,
            scheduleWaitingSince: undefined,
            scheduleBranchRetryAt: undefined,
          }
        : saved;
    const disable = async (error: AutomationDenied) => {
      logFailure("A schedule was turned off", error, {
        owner: store.owner,
        agentId,
      });
      const updated = await store.update("agent", agent.id, {
        intervalMinutes: 0,
        cronExpression: undefined,
        nextRunAt: undefined,
        scheduleDisabledReason: error.message,
      });
      await queueScheduleCompletion(store, updated);
    };
    try {
      await workspaceAutomationAccess(store, agent);
    } catch (error) {
      if (error instanceof AutomationDenied) return disable(error);
      // Roll back and leave the run due for the next dispatch.
      throw error;
    }
    if (await settleSchedule(store, agent, wait)) return;
    const active = await store.active();
    const project = await store.get("project", agent.projectId);
    const investigation = defaultInvestigation(agent, project);
    const own = active.some((run) => run.agentId === agentId);
    const overlap = active.some((run) =>
      scopeOverlap({ agent, project, investigation }, runScope(run)),
    );
    // A busy branch can keep a cron out of several dispatch batches.
    // Capacity retries and new times still have the usual lateness check.
    const since = agent.scheduleWaitingSince;
    const branchWait =
      agent.scheduleBranchRetryAt === next &&
      since !== undefined &&
      since <= next;
    // The queue has ended a late wait above.
    const late =
      !wait &&
      (agent.cronExpression || agent.maxScheduledRuns || agent.scheduleEndAt) &&
      Date.now() - next > SCHEDULE_LATE_MS;
    if (
      !own &&
      overlap &&
      projectRepository(project) &&
      (branchWait || !late)
    ) {
      const retry = scheduleRetry(agent, Date.now(), "branch");
      if (retry) await store.update("agent", agentId, retry);
      else await skipSchedule(store, agent, scheduleConflict, wait);
      return;
    }
    const conflict = own || (overlap && !projectRepository(project));
    const missed = branchWait
      ? Date.now() >= waitDeadline(agent, since, MAX_RUN_WAIT_MS)
      : late;
    if (conflict || missed) {
      await skipSchedule(
        store,
        agent,
        conflict ? scheduleConflict : scheduleMissed,
        wait,
      );
      return;
    }
    // A full batch left an earlier schedule out. Keep this time eligible
    // under the same wait limits without reserving a slot ahead of it.
    if (defer) {
      // A renewal alone cannot tell us that a free branch lacks capacity.
      if (branchWait) return;
      const retry = scheduleRetry(agent, Date.now(), "capacity");
      if (retry) await store.update("agent", agentId, retry);
      // No reservation was attempted, so we don't know that capacity ran out.
      else await skipSchedule(store, agent, scheduleMissed, wait);
      return;
    }
    // Keep the account lock while rolling back a rejected reservation.
    await store.query("SAVEPOINT scheduled_admission");
    try {
      await enqueue(
        store,
        agentId,
        true,
        undefined,
        undefined,
        agent.schedulePaymentMethod,
      );
      await store.query("RELEASE SAVEPOINT scheduled_admission");
    } catch (error) {
      await store.query("ROLLBACK TO SAVEPOINT scheduled_admission");
      // Admission rechecks the identity after the schedule checks above.
      if (error instanceof AutomationLookupError) throw error;
      if (error instanceof AutomationDenied) return disable(error);
      // Nothing was saved, so a wait in the queue can try again until it ends.
      if (wait && databaseBusy(error)) throw error;
      const full = error instanceof AdmissionCapacityError;
      // The queue may check a long branch wait rarely. Its hour for a slot
      // starts when the branch is found free, not at the last check.
      const freed =
        observed && branchWait && Date.now() - since > SCHEDULE_WAIT_MS
          ? {
              ...agent,
              nextRunAt: Date.now(),
              scheduleWaitingSince: undefined,
            }
          : agent;
      const retry = full
        ? scheduleRetry(freed, Date.now(), "capacity")
        : undefined;
      if (retry) {
        await store.update("agent", agentId, retry);
        return full && error.reason === "hosted_capacity" ? "full" : undefined;
      }
      logFailure("A scheduled run could not start", error, {
        owner: store.owner,
        agentId,
      });
      // Retrying cannot succeed until someone changes the agent or account.
      if (
        error instanceof AllowanceError ||
        error instanceof UnsupportedExecutionPolicy
      )
        await store.update("agent", agentId, {
          intervalMinutes: 0,
          cronExpression: undefined,
          nextRunAt: undefined,
          scheduleDisabledReason: error.message,
        });
      else
        await skipSchedule(
          store,
          agent,
          scheduleFailure(error),
          wait,
          full && error.reason === "hosted_capacity",
        );
    }
  });
}
export async function validateTestAgent(
  store: PostgresStore,
  agent: AgentInput,
) {
  const test = (
    await store.query(
      "SELECT * FROM lux_tests WHERE owner=$1 AND project_id=$2",
      [store.owner, agent.projectId],
    )
  ).rows[0];
  if (test) {
    ensure(
      !test.cleanup_requested_at &&
        new Date(test.expires_at).getTime() > Date.now(),
      "This test is closed or expired.",
      409,
    );
    ensure(
      agent.maxMinutes <= 10 && !scheduleEnabled(agent),
      "Tests allow at most 10 minutes and no repeat schedule.",
    );
  }
  return test;
}

export function missingServices() {
  return [
    ...[
      "APP_ORIGIN",
      "DATABASE_URL",
      "LUX_CSRF_SECRET",
      "LUX_ENCRYPTION_KEY",
      "CRON_SECRET",
      "S3_BUCKET",
      "AWS_REGION",
    ].filter((name) => !process.env[name]),
    ...missingIdentitySettings(),
  ];
}

export function hostedServiceCheck() {
  const missing = missingServices();
  if (missing.length)
    log.error("Hosted configuration is incomplete", { missing });
  return {
    label: "Agent availability",
    status: missing.length ? ("fail" as const) : ("pass" as const),
    detail: missing.length
      ? "Lux cannot start agents right now. Please try again later."
      : "Lux is ready to start agents.",
  };
}

export function activeRunCountSql(
  owner: "$1" | "w.owner",
  runs: "lux_records" | "unfinished" = "lux_records",
) {
  return `SELECT (SELECT count(*) FROM lux_jobs WHERE owner=${owner} AND state NOT IN ('retired','blocked'))
        + (SELECT count(*) FROM ${runs} WHERE owner=${owner} AND kind='run'
          AND ${NATIVE_RUN_SQL}
          AND data->>'state' NOT IN ('completed','stopped','failed') AND NOT (data->>'state'='blocked' AND data->>'completedAt' IS NOT NULL))`;
}

export async function activeRunCount(store: PostgresStore) {
  return (
    await store.query(`${activeRunCountSql("$1")} AS count`, [store.owner])
  ).rows[0]!.count as number;
}

// Returns the account's limits. They and its number of runs stay as they are
// until the caller's transaction ends, because it holds the account lock.
async function requireWorkspaceCapacity(store: PostgresStore) {
  const limits = await accountLimits(store);
  if ((await activeRunCount(store)) >= limits.concurrent_runs)
    throw new AdmissionCapacityError(
      "workspace_capacity",
      "Your concurrent run limit is reached.",
    );
  return limits;
}

// Every account's starts wait for this lock, so take it only after the provider
// has answered. Another start may have used the last place meanwhile.
async function admitHostedRun(store: PostgresStore, local: boolean) {
  await lockHostedAdmission(store);
  const platform = await platformLimits(store);
  if (!local) requireHostedPlace(platform, await hostedRunCount(store));
  return platform;
}

async function reserveAllowance(
  store: PostgresStore,
  reservedCents: number,
  limits: Awaited<ReturnType<typeof accountLimits>>,
  { monthlyCents: globalLimit }: PlatformLimits,
) {
  // Provider access is checked for the selected model before admission.
  await store.query(
    "INSERT INTO lux_limits(owner,concurrent_runs,monthly_cents) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
    [store.owner, limits.concurrent_runs, limits.monthly_cents],
  );
  const globalUsage = await store.query(
    `INSERT INTO lux_usage(owner,month,cents) VALUES('__platform__',date_trunc('month',now() AT TIME ZONE 'UTC')::date,$1) ON CONFLICT(owner,month) DO UPDATE SET cents=lux_usage.cents+EXCLUDED.cents WHERE lux_usage.cents+EXCLUDED.cents<=$2 RETURNING cents`,
    [reservedCents, globalLimit],
  );
  if (reservedCents > globalLimit || globalUsage.rowCount !== 1)
    throw new AllowanceError(
      "The platform has reached its monthly spending limit.",
    );
  const usage = await store.query(
    `INSERT INTO lux_usage(owner,month,cents) VALUES($1,date_trunc('month',now() AT TIME ZONE 'UTC')::date,$2) ON CONFLICT(owner,month) DO UPDATE SET cents=lux_usage.cents+EXCLUDED.cents WHERE lux_usage.cents+EXCLUDED.cents<=$3 RETURNING cents`,
    [store.owner, reservedCents, limits.monthly_cents],
  );
  if (reservedCents > limits.monthly_cents || usage.rowCount !== 1)
    throw new AllowanceError(
      "This run's cost limit is more than the rest of your monthly spending limit.",
    );
  return { usage, globalUsage, globalLimit };
}

export async function enqueue(
  store: PostgresStore,
  agentId: string,
  scheduled = false,
  findingId?: string,
  source?: "web" | "api" | "slack" | "discord" | "schedule" | "deployment",
  paymentMethod?: PaymentMethod,
  repairRequest?: RepairRequest,
  expectedFixReview?: string,
  billingKey?: { id?: string; revision?: number },
  verificationMinutes?: number,
  preview?: PreviewPreparation,
  fixPreference?: import("./repair-rules.ts").FixChoice,
) {
  const service = hostedServiceCheck();
  ensure(service.status === "pass", service.detail, 503);
  return store.transaction(async () => {
    // The account may have changed since the request arrived.
    ensure(!(await isPersonRemoved(store)), "Account access is disabled.", 403);
    const fix = repairRequest
      ? await prepareRepair(store, repairRequest)
      : findingId
        ? await prepareVerification(
            store,
            findingId,
            await launchDefaults(store),
            verificationMinutes,
          )
        : preview;
    if (expectedFixReview) {
      ensure(
        fix && ("check" in fix || "nativeCheck" in fix),
        "Only a fix check accepts a review revision.",
        400,
      );
      fixReview(fix, expectedFixReview);
    }

    const agent = fix?.snapshot.agent || (await store.get("agent", agentId));
    // Checks and repairs replay the finding's workload. Only the new run
    // uses the agent's current automation identity, under the workspace lock.
    if (
      (findingId || repairRequest) &&
      !currentWorkspaceRequest() &&
      store.owner.startsWith("workspace:")
    ) {
      const current = await store.get("agent", agent.id);
      // Archiving stops new agent runs. Existing findings keep their snapshot.
      agent.automationId = current.automationId;
    }
    const automation = !currentWorkspaceRequest()
      ? await workspaceAutomationAccess(store, agent)
      : undefined;
    const project =
      fix?.snapshot.project || (await store.get("project", agent.projectId));
    await requireWorkspaceRunPolicy(
      store,
      agent,
      project,
      currentWorkspaceRequest()?.role || automation?.role,
    );
    ensure(!agent.archivedAt, "Restore this agent before running it.", 409);
    const method = selectedPaymentMethod(paymentMethod, agent.model);
    const local = agent.execution === "local_worker";
    ensure(!local || method !== "prepaid", CREDITS_NEED_HOSTED, 409);
    // Fix checks and repairs prepare their own execution; this guards agent runs.
    if (!fix || preview) requireHostedPolicy(agent, 409);
    await requireAgentExecution(store, agent, fix?.snapshot.project, true);
    if (agent.nativeRegression)
      ensure(
        (await store.get("project", agent.projectId)).origin ===
          agent.nativeRegression.origin,
        "The regression target origin changed. Save a new test for this target.",
        409,
      );
    agentSchema.parse(agent);
    ensure(
      !local || (!agent.inputFiles?.length && !agent.software?.clis?.length),
      "Uploaded files and selected CLIs require OpenAI-hosted execution.",
      409,
    );
    await requireSelectedInputFiles(store, agent.projectId, agent.inputFiles);
    const requesterId =
      repairRequest && source === "web" && !scheduled
        ? await repairRequesterId(
            store,
            currentWorkspaceRequest(),
            repairRequest.publisher
              ? undefined
              : project.repairSettings?.installationId,
          )
        : undefined;
    await runApiTokens(store, project, agent);
    // Without a place, stop before asking the provider.
    if (!local) await requireHostedCapacity(store);
    ensure(
      agent.maxCostCents && agent.maxCostCents > 0,
      "Set a projected cost limit before starting a run.",
    );
    const test = await validateTestAgent(store, agent);
    if (test) {
      ensure(
        !(await store.listRuns({ projectId: agent.projectId })).length,
        "Each test permits one run. Create a new test for another run.",
        409,
      );
    }
    const reservedMinutes = agent.maxMinutes + 10;
    const reservedCents = agent.maxCostCents;
    await requireProjectAllowance(store, agent.projectId, reservedCents);
    const limits = await requireWorkspaceCapacity(store);
    if (method === "prepaid")
      ensure(
        (await availableCreditMicros(store)) >= reservedCents * 10000,
        insufficientCredits,
        402,
      );
    const selectedKey =
      method === "prepaid"
        ? undefined
        : await selectedProviderKey(
            store,
            modelProvider(agent.model),
            billingKey?.id ?? agent.providerKeyId,
            false,
            billingKey?.revision,
          );
    await checkModelAccess(
      store,
      runModel(agent.model),
      method,
      selectedKey?.id,
    );
    const platform = await admitHostedRun(store, local);
    const { usage, globalUsage, globalLimit } = await reserveAllowance(
      store,
      reservedCents,
      limits,
      platform,
    );
    let run = await reservePrepaid(
      store,
      await new Runner(store).startRun(
        agent.id,
        scheduled,
        fix,
        source,
        method,
        { agent, project },
      ),
    );
    const attemptId = randomUUID();
    run = await store.update("run", run.id, {
      ...(fixPreference ? { fixPreference } : {}),
      ...(requesterId ? { repairRequesterId: requesterId } : {}),
      startedBy:
        currentWorkspaceRequest()?.actor || automation?.actor || store.owner,
      ...(selectedKey
        ? {
            providerKeyId: selectedKey.id,
            providerKeyRevision: selectedKey.revision,
            providerKeyName: selectedKey.name,
          }
        : {}),
      ...(local
        ? { execution: "local_worker" }
        : {
            execution: "openai_hosted",
            snapshot: {
              ...run.snapshot,
              agent: {
                ...run.snapshot.agent,
                mode: "vanilla",
                maxFindings: agent.maxFindings,
              },
            },
            model: runModel(agent.model),
            sessionAttempt: attemptId,
            ...(agent.nativeRegression
              ? { nativeCheck: agent.nativeRegression }
              : {}),
          }),
    });
    if (automation)
      await recordWorkspaceAudit(store, {
        actor: automation.actor!,
        action: "run.started",
        resourceId: run.id,
      });
    if (local)
      await queueLocalWorker(store, run, reservedMinutes, reservedCents);
    else {
      await recordReservation(
        store,
        run,
        attemptId,
        reservedMinutes,
        reservedCents,
        "hosted",
      );
      reconcileSoon(store.owner, run.id);
    }
    if (
      scheduleEnabled(agent) &&
      (limits.monthly_cents - usage.rows[0]!.cents < reservedCents ||
        globalLimit - globalUsage.rows[0]!.cents < reservedCents)
    )
      await store.update("agent", agentId, {
        intervalMinutes: 0,
        cronExpression: undefined,
        nextRunAt: undefined,
        scheduleDisabledReason:
          "The remaining allowance cannot cover another run. Edit the assignment to enable its schedule again.",
      });
    return run;
  });
}
export {
  startManualRun,
  cancelQueuedStart,
  startQueuedRun,
  queuedStartView,
} from "./run-admission.ts";
export type { ManualStart } from "./run-admission.ts";

export async function command(
  store: PostgresStore,
  runId: string,
  name: string,
  message?: string,
  stopReason = "Stopped by user",
) {
  if (!["stop", "pause"].includes(name))
    await requireRunNotDeleting(store, runId);
  const current = await store.get("run", runId);
  if (nativeExecution(current)) {
    return store.transaction(async () => {
      if (!["stop", "pause"].includes(name))
        await requireRunNotDeleting(store, runId);
      const run = await store.get("run", runId);
      ensure(
        !((run.fixCheck || run.nativeCheck) && name === "message"),
        "A fix check cannot change its saved procedure.",
        409,
      );
      ensure(!runFinished(run), "Run has already ended.", 409);
      if (name === "stop") {
        if (run.state !== "stopping") {
          await store.update("run", runId, {
            state: "stopping",
            stopReason,
            budgetPause: undefined,
            budgetResume: undefined,
          });
          await store.event(runId, "Stop requested.");
        }
      } else if (name === "pause") {
        ensure(
          ["queued", "running"].includes(run.state),
          "This run cannot be paused now.",
          409,
        );
        await store.update("run", runId, {
          state: "pausing",
          remainingMs: Math.max(0, run.deadline - Date.now()),
        });
        await store.event(runId, "Pause requested.");
      } else if (name === "resume") {
        ensure(run.state === "paused", "Only a paused run can resume.", 409);
        if (run.budgetPause) return resumeBudgetRun(store, runId);
        ensure(
          (run.remainingMs ?? 0) > 0,
          "This run has no time remaining.",
          409,
        );
        // The provider call below must not hold the platform-wide lock.
        await requireHostedCapacity(store);
        if (run.sessionId)
          await (
            await accountProvider(store, false, run)
          ).message(
            run.sessionId,
            "Resume the original assignment. Inspect current state before any write. Do not repeat uncertain operations.",
          );
        await store.update("run", runId, {
          state: run.sessionId ? "running" : "queued",
          deadline: Date.now() + run.remainingMs!,
        });
        await store.event(runId, "Run resumed.");
      } else {
        ensure(
          name === "message" && ["queued", "running"].includes(run.state),
          "Resume the run before sending instructions.",
          409,
        );
        ensure(
          message?.trim() && message.trim().length <= 10000,
          "Enter a message of at most 10,000 characters.",
        );
        await store.query(
          "INSERT INTO lux_commands(id,owner,run_id,command,message) VALUES($1,$2,$3,'message',$4)",
          [randomUUID(), store.owner, runId, redact(message!)],
        );
        await store.event(runId, "Instruction queued.");
      }
      // Apply stop, pause, resume, or the instruction without a scheduler wait.
      reconcileSoon(store.owner, runId);
      return store.get("run", runId);
    });
  }
  return store.transaction(async () => {
    const run = await store.get("run", runId);
    if (!["stop", "pause"].includes(name))
      await requireRunNotDeleting(store, runId);
    if (name === "resume") agentSchema.parse(run.snapshot.agent);
    ensure(
      !run.fixCheck || name !== "message",
      "A fix check cannot change its saved procedure.",
      409,
    );
    ensure(!runFinished(run), "Run has already ended.", 409);
    const job = (
      await store.query(
        "SELECT state FROM lux_jobs WHERE owner=$1 AND run_id=$2",
        [store.owner, runId],
      )
    ).rows[0];
    if (name === "close") {
      ensure(
        job?.state === "retired" && run.state === "blocked",
        "Only a blocked run with a removed worker can be closed.",
        409,
      );
      await store.event(
        runId,
        "User closed this run after manual review. Outstanding resource cleanup was not certified by Lux.",
      );
      return store.update("run", runId, {
        state: "failed",
        error:
          "Closed after manual review. Inspect resource records for any cleanup that Lux could not verify.",
      });
    }
    ensure(
      job && ["queued", "launching", "active"].includes(job.state),
      "The worker is unavailable. Review cleanup and start a new run.",
      409,
    );
    if (name === "pause") {
      ensure(
        ["queued", "running", "verifying"].includes(run.state),
        "Run cannot pause now.",
        409,
      );
      await store.update("run", runId, {
        state: "pausing",
        remainingMs: Math.max(0, run.deadline - Date.now()),
      });
    } else if (name === "stop")
      await store.update("run", runId, {
        state: "stopping",
        stopReason: "Stopped by user",
      });
    else if (name === "resume")
      ensure(
        ["paused", "blocked"].includes(run.state),
        "Run cannot resume now.",
        409,
      );
    else
      ensure(
        name === "message" &&
          message?.trim() &&
          ["running", "verifying"].includes(run.state),
        "No running session for this message.",
        409,
      );
    await store.query(
      "INSERT INTO lux_commands(id,owner,run_id,command,message) VALUES($1,$2,$3,$4,$5)",
      [randomUUID(), store.owner, runId, name, redact(message)],
    );
    await store.event(
      runId,
      `${name.charAt(0).toUpperCase() + name.slice(1)} requested.`,
    );
    return store.get("run", runId);
  });
}

export async function continueRun(
  store: PostgresStore,
  runId: string,
  input: unknown,
) {
  await requireRunNotDeleting(store, runId);
  const data = continuationSchema.parse(input);
  const key = `continue:${data.requestId}`;
  const fingerprint = digest(JSON.stringify([runId, data]));
  return store.transaction(async () => {
    await requireRunNotDeleting(store, runId);
    ensure(!(await isPersonRemoved(store)), "Account access is disabled.", 403);
    const receipt = (
      await store.query(
        "SELECT fingerprint,response FROM lux_customer_requests WHERE owner=$1 AND request_key=$2",
        [store.owner, key],
      )
    ).rows[0];
    if (receipt) {
      ensure(
        receipt.fingerprint === fingerprint,
        "This continuation request ID was already used with different inputs.",
        409,
      );
      return receipt.response;
    }
    const run = await store.get("run", runId);
    const automation = !currentWorkspaceRequest()
      ? await workspaceAutomationAccess(store, run.snapshot.agent)
      : undefined;
    await requireWorkspaceRunPolicy(
      store,
      { ...run.snapshot.agent, execution: run.execution },
      run.snapshot.project,
      currentWorkspaceRequest()?.role || automation?.role,
    );
    agentSchema.parse(run.snapshot.agent);
    ensure(
      !hasFixedRunBudget(run),
      "This test has a fixed budget. Start a new run to add time or budget.",
      409,
    );
    ensure(
      ["stopped", "blocked"].includes(run.state) && !run.fixCheck,
      "Only a stopped or blocked test run can continue after cleanup.",
      409,
    );
    ensure(
      !(await evidenceExpired(store, runId)),
      "Evidence has expired. Start a new run.",
      409,
    );
    ensure(
      (run.continuation?.number || 0) === data.expectedContinuation,
      "This run has already continued. Reload before adding allowance.",
      409,
    );
    ensure(
      !run.uncertainWrite && !run.sessionCreating,
      "An operation has an unknown result. This run cannot safely continue.",
      409,
    );
    const job = (
      await store.query("SELECT * FROM lux_jobs WHERE owner=$1 AND run_id=$2", [
        store.owner,
        runId,
      ])
    ).rows[0];
    ensure(
      nativeExecution(run)
        ? !job || job.state === "retired"
        : job?.state === "retired",
      "Wait for confirmed worker removal before continuing.",
      409,
    );
    await settleReservation(
      store,
      runId,
      job?.attempt_id || run.sessionAttempt!,
    );
    ensure(
      !(
        await store.query(
          "SELECT 1 FROM lux_sessions WHERE owner=$1 AND run_id=$2 AND NOT closed LIMIT 1",
          [store.owner, runId],
        )
      ).rowCount,
      "Wait for model session cleanup before continuing.",
      409,
    );
    // A lost RPC response does not mean a product action is unfinished.
    // The worker is absent and model sessions are closed. Check the product
    // action journal below; never replay the old RPC or clear its audit record.
    ensure(
      !(
        await store.query(
          "SELECT 1 FROM lux_calls WHERE owner=$1 AND run_id=$2 AND state='started' LIMIT 1",
          [store.owner, runId],
        )
      ).rowCount,
      "A tool call has an unknown result. This run cannot safely continue.",
      409,
    );
    ensure(
      (await store.forRun("resource", runId)).every(
        (resource) => resource.state === "complete",
      ),
      "Resource cleanup must be verified before continuing.",
      409,
    );
    const cost = await runCost(store, run);
    ensure(
      hasCompleteRunCost(cost),
      "Run cost is not complete. Wait for confirmed usage and worker costs before continuing.",
      409,
    );
    const maxCostCents = data.maxCostCents ?? runCostLimit(run);
    ensure(
      maxCostCents >= runCostLimit(run),
      "The total cost limit cannot be lower than the current limit.",
      409,
    );
    ensure(
      maxCostCents * 10000 > cost.totalEstimatedMicros,
      "Set a total cost limit above recorded cost before continuing.",
      409,
    );
    await store.get("agent", run.agentId);
    await store.get("project", run.snapshot.project.id);
    const service = hostedServiceCheck();
    ensure(service.status === "pass", service.detail, 503);
    const local = run.execution === "local_worker";
    await requireAgentExecution(
      store,
      {
        ...run.snapshot.agent,
        execution: local ? "local_worker" : "openai_hosted",
      },
      run.snapshot.project,
      true,
    );
    const test = await validateTestAgent(store, run.snapshot.agent);
    if (test)
      ensure(
        data.additionalMinutes <= 10,
        "Disposable tests allow at most 10 minutes per allocation.",
        409,
      );
    const active = (await store.active()).filter((other) => other.id !== runId);
    ensure(
      !activeLuxTest(active),
      "A Lux test run is active. Wait for it to end before continuing another run.",
      409,
    );
    ensure(
      !active.some(
        (other) =>
          other.agentId === run.agentId ||
          scopeOverlap(runScope(run), runScope(other)),
      ),
      "An unfinished run overlaps this assignment. Stop it before continuing.",
      409,
    );
    ensure(
      !local || !run.snapshot.agent.inputFiles?.length,
      "Uploaded files and selected CLIs require OpenAI-hosted execution.",
      409,
    );
    await requireSelectedInputFiles(
      store,
      run.snapshot.project.id,
      run.snapshot.agent.inputFiles,
    );
    await runApiTokens(store, run.snapshot.project, {
      ...run.snapshot.agent,
      execution: local ? "local_worker" : "openai_hosted",
    });
    if (!local) await requireHostedCapacity(store);
    const reservedMinutes = data.additionalMinutes + 10;
    // Earlier attempts are settled, so only the raised limit is new exposure.
    const reservedCents =
      maxCostCents - Math.ceil(cost.totalEstimatedMicros / 10000);
    await requireProjectAllowance(
      store,
      run.snapshot.project.id,
      reservedCents,
    );
    const limits = await requireWorkspaceCapacity(store);
    await checkModelAccess(
      store,
      currentModel(run.model) || MODEL,
      runBillingMode(run),
      run.providerKeyId || "default",
      run.providerKeyRevision || 1,
    );
    const platform = await admitHostedRun(store, local);
    await reserveAllowance(store, reservedCents, limits, platform);
    const candidate = run.candidateId
      ? await store.get("finding", run.candidateId)
      : null;
    const continuation = {
      number: data.expectedContinuation + 1,
      createdAt: new Date().toISOString(),
      minutes: data.additionalMinutes,
      maxCostCents,
    };
    await store.update("run", runId, {
      execution: local ? "local_worker" : "openai_hosted",
      continuation,
      model: currentModel(run.model),
      budgetCents: undefined,
      budgetPause: undefined,
      budgetResume: undefined,
      reportRequest: undefined,
      keepTesting: undefined,
      state: "queued",
      deadline: Date.now() + data.additionalMinutes * 60000,
      phase: candidate?.status === "candidate" ? "verify" : "explore",
      candidateId: candidate?.status === "candidate" ? candidate.id : undefined,
      sessionId: undefined,
      explorerSessionId: undefined,
      verifierSessionIds: [],
      sessionAttempt: undefined,
      sessionCreating: false,
      ignoredTurnId: undefined,
      remoteClosed: false,
      remainingMs: undefined,
      error: undefined,
      stopReason: undefined,
    });
    const attemptId = randomUUID();
    const queued = await store.update("run", runId, {
      sessionAttempt: attemptId,
      vanillaStartedAt: undefined,
      vanillaResult: undefined,
      blockers: undefined,
      nativeArtifactsSaved: undefined,
      nativeCleanupAttempts: 0,
      completedAt: undefined,
    });
    if (local)
      await queueLocalWorker(store, queued, reservedMinutes, reservedCents);
    else {
      await recordReservation(
        store,
        queued,
        attemptId,
        reservedMinutes,
        reservedCents,
        "hosted",
      );
      reconcileSoon(store.owner, runId);
    }
    const result = await store.get("run", runId);
    await store.event(
      runId,
      `Continuation ${continuation.number} queued with ${local ? "a local worker" : "a new hosted session"}.`,
    );
    await store.query(
      "INSERT INTO lux_customer_requests(owner,request_key,fingerprint,status,response) VALUES($1,$2,$3,201,$4)",
      [store.owner, key, fingerprint, JSON.stringify(result)],
    );
    return result;
  });
}
