import type { Run } from "./domain.ts";

export const MAX_RUN_SESSIONS = 100;
export const MAX_RUN_MINUTES = 1440;
export const MAX_WORKER_MINUTES = MAX_RUN_MINUTES + 10;

export function hasFixedRunBudget(run: Run) {
  return Boolean(
    run.prepaidBudgetCents ||
    run.billing?.budgetIncludesMarkup ||
    run.billing?.mode === "prepaid",
  );
}

export function runCostLimit(run: Run) {
  return (
    run.prepaidBudgetCents ||
    run.budgetCents ||
    run.continuation?.maxCostCents ||
    run.snapshot.agent.maxCostCents
  );
}

export function hasCompleteRunCost(cost?: {
  meteringUnknown: boolean;
  modelUsage: { state: string }[];
  workerAttempts: { chargedMinutes: number | null }[];
}) {
  return Boolean(
    cost &&
    !cost.meteringUnknown &&
    cost.modelUsage.every((row) => row.state !== "pending") &&
    cost.workerAttempts.every((row) => row.chargedMinutes !== null),
  );
}

export function runLimits(run: Run) {
  return {
    minutes: run.continuation?.minutes ?? run.snapshot.agent.maxMinutes,
    maxCostCents: runCostLimit(run),
  };
}

// A hosted run that makes no model or tool progress for this long is stopped,
// so a stuck session does not hold a run slot until its time limit.
export const IDLE_RUN_MS = 30 * 60000;

export function nativeRunExpiresAt(run: Run) {
  return (
    Date.parse(run.continuation?.createdAt || run.createdAt) +
    (runLimits(run).minutes + 10) * 60000
  );
}

export function budgetSessionAvailable(run: Run, now = Date.now()) {
  return (
    run.state === "paused" &&
    !!run.sessionId &&
    !!run.budgetPause &&
    Date.parse(run.budgetPause.expiresAt) > now &&
    (run.remainingMs ?? 0) > 0
  );
}
