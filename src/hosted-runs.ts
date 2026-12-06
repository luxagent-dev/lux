import { requireProjectAllowance } from "./project-allowances.ts";
import { requireRunNotDeleting } from "./workspace-data.ts";
import { requireWorkspaceRunPolicy } from "./workspace-policy.ts";
import { requireAgentExecution } from "./connectors.ts";
import { recordWorkspaceAudit } from "./workspace-audit-events.ts";
import { workspaceAutomationAccess } from "./service-accounts.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import { prepareVerification } from "./verification.ts";
import { launchDefaults } from "./launch-defaults.ts";
import { selectedProviderKey } from "./provider-key-storage.ts";
import { modelProvider } from "./models.ts";
import { requireSelectedInputFiles } from "./project-files.ts";
import { requireSelectedApiCredentials } from "./api-credentials.ts";
import { runFinished } from "./run-transitions.ts";
import { log } from "./operational-logs.ts";
import { resumeBudgetRun } from "./run-budget.ts";
import { nativeExecution, NATIVE_RUN_SQL } from "./native-execution.ts";
import { prepareRepair } from "./repair.ts";
import type { RepairRequest } from "./repair.ts";
import {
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
import { isDeepStrictEqual } from "node:util";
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
  agentSchema,
  ScopeConflictError,
} from "./domain.ts";
import type {
  AgentInput,
  UsageLedger,
  PaymentMethod,
  QueuedStart,
  Run,
} from "./domain.ts";
import { MAX_RUN_MINUTES } from "./run-limits.ts";
import { accountProvider, checkModelAccess } from "./account-openai.ts";
import {
  requirePrepaidRunAvailability,
  fundedRunMinutes,
  selectedPaymentMethod,
  runBillingMode,
} from "./prepaid.ts";
import { fixReview } from "./fix-check.ts";
import {
  nextEligibleScheduleTime,
  scheduleDue,
  scheduleEnabled,
  scheduleStopReason,
} from "./schedule.ts";
import { queueScheduleCompletion } from "./outgoing-webhook.ts";
import { activeLuxTest } from "./self-test.ts";
import { queueLocalWorker } from "./local-worker.ts";

class AllowanceError extends UserError {
  constructor(message: string) {
    super(message, 429);
  }
}

export async function usageLedger(store: PostgresStore): Promise<UsageLedger> {
  const limits = await accountLimits(store);
  const {
    rows: [row],
  } = await store.query(
    `SELECT to_char(date_trunc('month',now()),'YYYY-MM') AS month,
      COALESCE(u.minutes,0) AS committed,
      COALESCE((SELECT sum(reserved_minutes)::int FROM lux_reservations WHERE owner=$1
        AND month=date_trunc('month',now() AT TIME ZONE 'UTC')::date AND settled_at IS NULL),0) AS reserved,
      (SELECT count(*)::int FROM lux_jobs WHERE owner=$1 AND state IN ('launching','active','retiring')) AS workers
    FROM (VALUES ($1::text)) AS account(owner)
    LEFT JOIN lux_usage u ON u.owner=account.owner AND u.month=date_trunc('month',now() AT TIME ZONE 'UTC')::date`,
    [store.owner],
  );
  return {
    month: row!.month,
    reservedMinutes: row!.reserved,
    usedMinutes: row!.committed - row!.reserved,
    monthlyMinutes: limits.monthly_minutes,
    remainingMinutes: Math.max(0, limits.monthly_minutes - row!.committed),
    activeWorkers: row!.workers,
    concurrentRuns: limits.concurrent_runs,
  };
}

export async function enqueueScheduled(store: PostgresStore, agentId: string) {
  return store.transaction(async () => {
    const agent = await store.get("agent", agentId);
    if (
      !scheduleEnabled(agent) ||
      !agent.nextRunAt ||
      agent.nextRunAt > Date.now()
    )
      return;
    try {
      await workspaceAutomationAccess(store, agent);
    } catch (error) {
      const updated = await store.update("agent", agent.id, {
        intervalMinutes: 0,
        cronExpression: undefined,
        nextRunAt: undefined,
        scheduleDisabledReason:
          error instanceof Error
            ? error.message
            : "Workspace automation is unavailable.",
      });
      await queueScheduleCompletion(store, updated);
      return;
    }
    const advance = async (from: number, reason?: string) => {
      const nextRunAt = nextEligibleScheduleTime(agent, from);
      const updated = await store.update(
        "agent",
        agentId,
        nextRunAt
          ? {
              nextRunAt,
              ...(reason
                ? {
                    skippedScheduledRuns: (agent.skippedScheduledRuns ?? 0) + 1,
                    lastScheduleSkipReason: reason,
                  }
                : {}),
            }
          : {
              intervalMinutes: 0,
              cronExpression: undefined,
              nextRunAt: undefined,
              scheduleDisabledReason: "Schedule end reached.",
              ...(reason
                ? {
                    skippedScheduledRuns: (agent.skippedScheduledRuns ?? 0) + 1,
                    lastScheduleSkipReason: reason,
                  }
                : {}),
            },
      );
      if (!nextRunAt) await queueScheduleCompletion(store, updated);
    };
    const stopReason = scheduleStopReason(agent);
    if (stopReason) {
      const completed = await store.update("agent", agentId, {
        intervalMinutes: 0,
        cronExpression: undefined,
        nextRunAt: undefined,
        scheduleDisabledReason: stopReason,
      });
      await queueScheduleCompletion(store, completed);
      return;
    }
    const now = new Date();
    if (
      agent.scheduledMonth === now.toISOString().slice(0, 7) &&
      (agent.scheduledRuns ?? 0) >= agent.scheduleWindow.maxRunsPerMonth
    ) {
      const nextMonth = Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth() + 1,
        1,
      );
      await advance(nextMonth - 1);
      return;
    }
    if (!scheduleDue(agent)) {
      await advance(
        Math.max(
          agent.lastScheduledRunAt ?? 0,
          Date.now() - agent.intervalMinutes * 60000,
        ),
      );
      return;
    }
    const active = await store.active();
    const project = await store.get("project", agent.projectId);
    const conflict = active.some(
      (run) =>
        run.agentId === agentId ||
        scopeOverlap({ agent, project }, run.snapshot),
    );
    if (
      conflict ||
      ((agent.cronExpression ||
        agent.maxScheduledRuns ||
        agent.scheduleEndAt) &&
        Date.now() - agent.nextRunAt > 120000)
    ) {
      await advance(
        Date.now(),
        conflict
          ? "A matching run was still active."
          : "The scheduled time was missed.",
      );
      return;
    }
    // Keep the account lock while rolling back a rejected reservation.
    await store.query("SAVEPOINT scheduled_admission");
    try {
      await enqueue(store, agentId, true);
      await store.query("RELEASE SAVEPOINT scheduled_admission");
    } catch (error) {
      await store.query("ROLLBACK TO SAVEPOINT scheduled_admission");
      if (error instanceof AllowanceError)
        await store.update("agent", agentId, {
          intervalMinutes: 0,
          cronExpression: undefined,
          nextRunAt: undefined,
          scheduleDisabledReason: error.message,
        });
      else
        await advance(
          Date.now(),
          "Admission failed; the scheduled time was skipped.",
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
      agent.maxActions <= 40 &&
        agent.maxMinutes <= 10 &&
        !scheduleEnabled(agent),
      "Tests allow at most 40 actions, 10 minutes, and no repeat schedule.",
    );
  }
  return test;
}

export function missingServices() {
  return [
    "APP_ORIGIN",
    "DATABASE_URL",
    "LUX_CSRF_SECRET",
    "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
    "CLERK_SECRET_KEY",
    "CLERK_WEBHOOK_SIGNING_SECRET",
    "LUX_ENCRYPTION_KEY",
    "CRON_SECRET",

    "S3_BUCKET",
    "AWS_REGION",
  ].filter((name) => !process.env[name]);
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

export const HOSTED_RUN_LIMIT = 5;
export async function hostedRunCount(store: PostgresStore) {
  return Number(
    (
      await store.query(
        `SELECT count(*)::int AS count FROM lux_records WHERE kind='run' AND ${NATIVE_RUN_SQL} AND data->>'state' NOT IN ('completed','stopped','failed') AND NOT (data->>'state'='blocked' AND data->>'completedAt' IS NOT NULL)`,
      )
    ).rows[0].count,
  );
}

export async function activeRunCount(store: PostgresStore) {
  return (
    await store.query(
      `SELECT (SELECT count(*) FROM lux_jobs WHERE owner=$1 AND state NOT IN ('retired','blocked'))
        + (SELECT count(*) FROM lux_records WHERE owner=$1 AND kind='run'
          AND ${NATIVE_RUN_SQL}
          AND data->>'state' NOT IN ('completed','stopped','failed') AND NOT (data->>'state'='blocked' AND data->>'completedAt' IS NOT NULL)) AS count`,
      [store.owner],
    )
  ).rows[0]!.count as number;
}

async function reserveAllowance(
  store: PostgresStore,
  reservedMinutes: number,
  _replay = false,
  _paymentMethod?: PaymentMethod,
) {
  // Provider access is checked for the selected model before admission.
  const defaults = await accountLimits(store);
  await store.query(
    "INSERT INTO lux_limits(owner,concurrent_runs,monthly_minutes) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
    [store.owner, defaults.concurrent_runs, defaults.monthly_minutes],
  );
  const limits = await accountLimits(store);
  const active = await activeRunCount(store);
  ensure(
    active < limits.concurrent_runs,
    "Your concurrent run limit is reached.",
    429,
  );
  const globalLimit = Number(process.env.LUX_MONTHLY_MINUTES || 10000);
  ensure(
    Number.isInteger(globalLimit) && globalLimit > 0,
    "Invalid global run-time limit.",
    503,
  );
  const globalUsage = await store.query(
    `INSERT INTO lux_usage(owner,month,minutes) VALUES('__platform__',date_trunc('month',now() AT TIME ZONE 'UTC')::date,$1) ON CONFLICT(owner,month) DO UPDATE SET minutes=lux_usage.minutes+EXCLUDED.minutes WHERE lux_usage.minutes+EXCLUDED.minutes<=$2 RETURNING minutes`,
    [reservedMinutes, globalLimit],
  );
  if (reservedMinutes > globalLimit || globalUsage.rowCount !== 1)
    throw new AllowanceError(
      "The platform has insufficient minutes for this run.",
    );
  const usage = await store.query(
    `INSERT INTO lux_usage(owner,month,minutes) VALUES($1,date_trunc('month',now() AT TIME ZONE 'UTC')::date,$2) ON CONFLICT(owner,month) DO UPDATE SET minutes=lux_usage.minutes+EXCLUDED.minutes WHERE lux_usage.minutes+EXCLUDED.minutes<=$3 RETURNING minutes`,
    [store.owner, reservedMinutes, limits.monthly_minutes],
  );
  if (reservedMinutes > limits.monthly_minutes || usage.rowCount !== 1)
    throw new AllowanceError(
      "Your monthly allowance has insufficient minutes for this run.",
    );
  return { limits, usage, globalUsage, globalLimit };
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
) {
  const service = hostedServiceCheck();
  ensure(service.status === "pass", service.detail, 503);
  return store.transaction(async () => {
    const method = selectedPaymentMethod(paymentMethod);
    requirePrepaidRunAvailability(method);
    const fix = repairRequest
      ? await prepareRepair(store, repairRequest)
      : findingId
        ? await prepareVerification(
            store,
            findingId,
            await launchDefaults(store),
            verificationMinutes,
          )
        : undefined;
    if (expectedFixReview) {
      ensure(
        fix && ("check" in fix || "nativeCheck" in fix),
        "Only a fix check accepts a review revision.",
        400,
      );
      fixReview(fix, expectedFixReview);
    }

    const agent = fix?.snapshot.agent || (await store.get("agent", agentId));
    const automation = !currentWorkspaceRequest()
      ? await workspaceAutomationAccess(store, agent)
      : undefined;
    await requireWorkspaceRunPolicy(
      store,
      agent,
      fix?.snapshot.project || (await store.get("project", agent.projectId)),
      currentWorkspaceRequest()?.role || automation?.role,
    );
    ensure(!agent.archivedAt, "Restore this agent before running it.", 409);
    const local = agent.execution === "local_worker";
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
      !local || !agent.apiCredentials?.length,
      "Saved API tokens require OpenAI-hosted execution.",
      409,
    );
    ensure(
      !local || (!agent.inputFiles?.length && !agent.software?.clis?.length),
      "Uploaded files and selected CLIs require OpenAI-hosted execution.",
      409,
    );
    await requireSelectedInputFiles(store, agent.projectId, agent.inputFiles);
    await requireSelectedApiCredentials(
      store,
      agent.projectId,
      agent.apiCredentials,
    );
    await store.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('lux-global-admission',0))",
    );
    ensure(
      local || (await hostedRunCount(store)) < HOSTED_RUN_LIMIT,
      "Hosted agent capacity is full. Try again later.",
      429,
    );
    ensure(
      agent.maxCostCents && agent.maxCostCents > 0,
      "Set a projected cost limit before starting a run.",
    );
    const test = await validateTestAgent(store, agent);
    if (test) {
      ensure(
        !(await store.list("run")).some(
          (r) => r.snapshot.project.id === agent.projectId,
        ),
        "Each test permits one run. Create a new test for another run.",
        409,
      );
    }
    const reservedMinutes =
      (method === "prepaid"
        ? fundedRunMinutes(agent.maxMinutes, agent.maxCostCents)
        : agent.maxMinutes) + 10;
    await requireProjectAllowance(store, agent.projectId, reservedMinutes);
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
      agent.model || MODEL,
      method,
      selectedKey?.id,
    );
    const { limits, usage, globalUsage, globalLimit } = await reserveAllowance(
      store,
      reservedMinutes,
      false,
      method,
    );
    let run = await new Runner(store).startRun(
      agent.id,
      scheduled,
      fix,
      source,
      method,
    );
    run = await store.update("run", run.id, {
      startedBy:
        currentWorkspaceRequest()?.actor || automation?.actor || store.owner,
    });
    if (automation)
      await recordWorkspaceAudit(store, {
        actor: automation.actor!,
        action: "run.started",
        resourceId: run.id,
      });
    if (selectedKey)
      run = await store.update("run", run.id, {
        providerKeyId: selectedKey.id,
        providerKeyRevision: selectedKey.revision,
        providerKeyName: selectedKey.name,
      });
    const attemptId = randomUUID();
    if (local) {
      run = await store.update("run", run.id, { execution: "local_worker" });
      await queueLocalWorker(store, run, reservedMinutes);
    } else {
      run = await store.update("run", run.id, {
        execution: "openai_hosted",
        snapshot: {
          ...run.snapshot,
          agent: {
            ...run.snapshot.agent,
            mode: "vanilla",
            maxFindings: agent.maxFindings,
          },
        },
        model: agent.model || MODEL,
        sessionAttempt: attemptId,
        ...(agent.nativeRegression
          ? { nativeCheck: agent.nativeRegression }
          : {}),
      });
      await recordReservation(
        store,
        run.id,
        attemptId,
        reservedMinutes,
        "hosted",
      );
    }
    if (
      scheduleEnabled(agent) &&
      (limits.monthly_minutes - usage.rows[0]!.minutes < reservedMinutes ||
        globalLimit - globalUsage.rows[0]!.minutes < reservedMinutes)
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
// Queued start lifecycle, stored as agent.queuedStart:
// none    --start, no conflict-------------> none (run created)
// none    --start, other agent overlaps----> waiting
// waiting --start or sweep, still overlaps-> waiting (blocking run refreshed)
// waiting --start or sweep, free-----------> none (run created)
// waiting --sweep, capacity full (429)-----> waiting
// waiting --sweep, admission fails---------> none (queuedStartError saved)
// waiting --sweep, waited too long---------> none (queuedStartError saved)
// waiting --cancel-------------------------> none
// The same agent's unfinished run is never queued behind; it stays a 409.
export type ManualStart =
  | { kind: "started"; run: Run }
  | { kind: "queued"; queuedStart: QueuedStart };
const QUEUED_START_LIMIT_MS = (MAX_RUN_MINUTES + 60) * 60_000;
export function queuedStartView(agentId: string, queuedStart: QueuedStart) {
  return {
    queued: true as const,
    agentId,
    ...queuedStart,
    message: `Waiting for ${queuedStart.waitingForAgentName} to finish. This run starts automatically after that.`,
  };
}
async function admitOrQueue(
  store: PostgresStore,
  agentId: string,
  request: Omit<QueuedStart, "waitingForRunId" | "waitingForAgentName">,
): Promise<ManualStart> {
  await store.query("SAVEPOINT manual_admission");
  try {
    const run = await enqueue(
      store,
      agentId,
      false,
      undefined,
      request.source,
      request.paymentMethod,
      undefined,
      undefined,
      request.providerKeyId === undefined &&
        request.providerKeyRevision === undefined
        ? undefined
        : { id: request.providerKeyId, revision: request.providerKeyRevision },
    );
    await store.query("RELEASE SAVEPOINT manual_admission");
    const agent = await store.get("agent", agentId);
    if (agent.queuedStart || agent.queuedStartError)
      await store.update("agent", agentId, {
        queuedStart: undefined,
        queuedStartError: undefined,
      });
    return { kind: "started", run };
  } catch (error) {
    await store.query("ROLLBACK TO SAVEPOINT manual_admission");
    if (!(error instanceof ScopeConflictError)) throw error;
    const queuedStart: QueuedStart = {
      ...request,
      waitingForRunId: error.runId,
      waitingForAgentName: error.agentName,
    };
    const agent = await store.get("agent", agentId);
    // Avoid a write per dispatch tick; it would refresh every open workspace.
    if (
      !isDeepStrictEqual(agent.queuedStart, queuedStart) ||
      agent.queuedStartError
    )
      await store.update("agent", agentId, {
        queuedStart,
        queuedStartError: undefined,
      });
    return { kind: "queued", queuedStart };
  }
}
// Start now, or wait for another agent's overlapping run to finish.
export async function startManualRun(
  store: PostgresStore,
  agentId: string,
  source?: QueuedStart["source"],
  paymentMethod?: PaymentMethod,
  billingKey?: { id?: string; revision?: number },
): Promise<ManualStart> {
  return store.transaction(async () => {
    const agent = await store.get("agent", agentId);
    ensure(!agent.archivedAt, "Restore this agent before running it.", 409);
    const current = agent.queuedStart;
    return admitOrQueue(store, agentId, {
      requestedAt: current?.requestedAt ?? new Date().toISOString(),
      ...(source ? { source } : {}),
      ...(paymentMethod ? { paymentMethod } : {}),
      ...(billingKey?.id ? { providerKeyId: billingKey.id } : {}),
      ...(billingKey?.revision !== undefined
        ? { providerKeyRevision: billingKey.revision }
        : {}),
    });
  });
}
export async function cancelQueuedStart(store: PostgresStore, agentId: string) {
  return store.transaction(async () => {
    const agent = await store.get("agent", agentId);
    if (!agent.queuedStart) return agent;
    return store.update("agent", agentId, { queuedStart: undefined });
  });
}
// Called by dispatch. Starts a waiting run once nothing overlaps it.
export async function startQueuedRun(store: PostgresStore, agentId: string) {
  return store.transaction(async () => {
    const agent = await store.get("agent", agentId);
    const queued = agent.queuedStart;
    if (!queued) return;
    const end = (queuedStartError: string) =>
      store.update("agent", agentId, {
        queuedStart: undefined,
        queuedStartError,
      });
    if (Date.now() - Date.parse(queued.requestedAt) > QUEUED_START_LIMIT_MS) {
      await end(
        `${queued.waitingForAgentName} did not finish in time, so this run did not start.`,
      );
      return;
    }
    const {
      waitingForRunId: _run,
      waitingForAgentName: _name,
      ...request
    } = queued;
    try {
      return await admitOrQueue(store, agentId, request);
    } catch (error) {
      if (error instanceof UserError && error.status === 429) return;
      await end(
        `This run did not start: ${
          error instanceof UserError ? error.message : "Lux could not admit it."
        }`,
      );
      if (!(error instanceof UserError))
        log.error("A queued start could not be admitted.", error);
    }
  });
}
export async function command(
  store: PostgresStore,
  runId: string,
  name: string,
  message?: string,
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
            stopReason: "Stopped by user",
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
        run.actions + data.additionalActions <= 40 &&
          data.additionalMinutes <= 10,
        "Disposable tests allow at most 40 total actions and 10 minutes per allocation.",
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
          scopeOverlap(run.snapshot, other.snapshot),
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
    await requireSelectedApiCredentials(
      store,
      run.snapshot.project.id,
      run.snapshot.agent.apiCredentials,
    );
    await store.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('lux-global-admission',0))",
    );
    ensure(
      local || (await hostedRunCount(store)) < HOSTED_RUN_LIMIT,
      "Hosted agent capacity is full. Try again later.",
      429,
    );
    const reservedMinutes = data.additionalMinutes + 10;
    await requireProjectAllowance(
      store,
      run.snapshot.project.id,
      reservedMinutes,
    );
    await checkModelAccess(
      store,
      run.model || MODEL,
      runBillingMode(run),
      run.providerKeyId || "default",
      run.providerKeyRevision || 1,
    );
    await reserveAllowance(store, reservedMinutes, false, runBillingMode(run));
    const candidate = run.candidateId
      ? await store.get("finding", run.candidateId)
      : null;
    const continuation = {
      number: data.expectedContinuation + 1,
      createdAt: new Date().toISOString(),
      actionLimit: run.actions + data.additionalActions,
      toolCallLimit: (run.toolCalls || 0) + data.additionalActions * 4,
      minutes: data.additionalMinutes,
      maxCostCents,
    };
    await store.update("run", runId, {
      execution: local ? "local_worker" : "openai_hosted",
      continuation,
      budgetCents: undefined,
      budgetPause: undefined,
      budgetResume: undefined,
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
    await store.update("run", runId, {
      sessionAttempt: attemptId,
      vanillaStartedAt: undefined,
      vanillaResult: undefined,
      blockers: undefined,
      nativeArtifactsSaved: undefined,
      nativeCleanupAttempts: 0,
      completedAt: undefined,
    });
    if (local)
      await queueLocalWorker(
        store,
        await store.get("run", runId),
        reservedMinutes,
      );
    else
      await recordReservation(
        store,
        runId,
        attemptId,
        reservedMinutes,
        "hosted",
      );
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
