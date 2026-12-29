import {
  accountLimits,
  reserveMonthlyAllowance,
  runBudgetReservation,
} from "./account-allowances.ts";
import { requireProjectAllowance } from "./project-allowances.ts";
import { requireRunNotDeleting } from "./workspace-data.ts";
import { requireWorkspaceRunPolicy } from "./workspace-policy.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import { workspaceAutomationAccess } from "./service-accounts.ts";
import { randomUUID } from "node:crypto";
import { ensure } from "./domain.ts";
import { runCost } from "./costs.ts";
import { digest } from "./secrets.ts";
import {
  lockHostedAdmission,
  requireHostedCapacity,
} from "./hosted-capacity.ts";
import { nativeExecution } from "./native-execution.ts";
import {
  budgetSessionAvailable,
  hasFixedRunBudget,
  runCostLimit,
} from "./run-limits.ts";
import { runBudgetSchema } from "./run-budget-inputs.ts";
import type { PostgresStore } from "./postgres.ts";

// State | event | guard | result
// paused at budget | save ceiling | live session, higher authorized total | paused
// paused at budget | continue | higher ceiling, time remaining, free platform slot | resume queued
// resume queued | repeated request | same request/body | return its receipt
// resume queued | provider confirms ceiling | same run/session | running
// paused or queued | stop/expiry | existing lifecycle rules | cleanup
export async function changeRunBudget(
  store: PostgresStore,
  runId: string,
  input: unknown,
) {
  await requireRunNotDeleting(store, runId);
  const data = runBudgetSchema.parse(input);
  const key = `budget:${data.requestId}`;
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
        "This budget request ID was already used with different inputs.",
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
    ensure(
      nativeExecution(run) &&
        !hasFixedRunBudget(run) &&
        !run.fixCheck &&
        !run.nativeCheck &&
        !run.repair,
      "This run does not support a budget increase. Start a new run.",
      409,
    );
    ensure(
      budgetSessionAvailable(run),
      "The saved session is unavailable or expired. Start a new run.",
      409,
    );
    ensure(
      !run.sessionCreating && !run.uncertainWrite,
      "An operation needs reconciliation before this run can continue.",
      409,
    );
    ensure(
      !run.budgetResume,
      "A continuation is already being reconciled. Wait for its result.",
      409,
    );
    ensure(
      data.expectedMaxCostCents === runCostLimit(run),
      "The budget changed. Reload before increasing it.",
      409,
    );
    ensure(
      data.maxCostCents >= runCostLimit(run) &&
        data.maxCostCents > run.budgetPause!.maxCostCents,
      "Set a total budget above the limit that paused this run.",
      409,
    );
    const cost = await runCost(store, run);
    ensure(
      !cost.meteringUnknown &&
        data.maxCostCents * 10000 > cost.totalEstimatedMicros,
      "Set a total budget above recorded spending. Wait if usage is unavailable.",
      409,
    );
    const reservation = await runBudgetReservation(store, run);
    ensure(
      reservation,
      "This session has no open spending reservation. Start a new run.",
      409,
    );
    const increase = data.maxCostCents - reservation.coveredCents;
    if (data.resume || increase > 0) await lockHostedAdmission(store);
    if (data.resume) await requireHostedCapacity(store);
    if (increase > 0) {
      await requireProjectAllowance(
        store,
        run.snapshot.project.id,
        increase,
        reservation.month,
      );
      const limits = await accountLimits(store);
      await reserveMonthlyAllowance(
        store,
        increase,
        limits.monthly_cents,
        reservation.month,
      );
      await store.query(
        "UPDATE lux_reservations SET reserved_cents=reserved_cents+$4 WHERE owner=$1 AND run_id=$2 AND attempt_id=$3 AND settled_at IS NULL",
        [store.owner, run.id, run.sessionAttempt, increase],
      );
    }
    const changed = await store.update("run", runId, {
      budgetCents: data.maxCostCents,
      ...(data.resume
        ? {
            budgetResume: {
              requestId: data.requestId,
              requestedAt: new Date().toISOString(),
            },
          }
        : {}),
      error: undefined,
    });
    if (data.maxCostCents !== runCostLimit(run))
      await store.event(
        runId,
        `Budget increased from $${(runCostLimit(run) / 100).toFixed(2)} to $${(data.maxCostCents / 100).toFixed(2)}.`,
      );
    if (data.resume)
      await store.event(runId, "Continuation of the saved session requested.");
    await store.query(
      "INSERT INTO lux_customer_requests(owner,request_key,fingerprint,status,response) VALUES($1,$2,$3,200,$4)",
      [store.owner, key, fingerprint, JSON.stringify(changed)],
    );
    return changed;
  });
}

export async function resumeBudgetRun(store: PostgresStore, runId: string) {
  const run = await store.get("run", runId);
  if (run.budgetResume) return run;
  return changeRunBudget(store, runId, {
    requestId: randomUUID(),
    expectedMaxCostCents: runCostLimit(run),
    maxCostCents: runCostLimit(run),
    resume: true,
  });
}
