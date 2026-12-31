import type { Run } from "./domain.ts";

export const MAX_RUN_SESSIONS = 100;
export const MAX_RUN_MINUTES = 1440;
export const MAX_RUN_WAIT_MS = (MAX_RUN_MINUTES + 60) * 60000;
export const SCHEDULE_WAIT_MS = 60 * 60000;
export const SCHEDULE_LATE_MS = 120000;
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

// The provider lets the request that crosses its limit finish, so a session's
// budget stays a little under the run's limit.
const SESSION_MARGIN_CENTS = 5;
export function sessionBudgetCents(limitCents: number, heldCents = 0) {
  return Math.max(1, limitCents - SESSION_MARGIN_CENTS - heldCents);
}

// One large step can use up the money held for the report. While the run is
// still under its own limit, the report may use the margin as well.
export function reportHeldCents(limitCents: number, spentCents: number) {
  return Math.ceil(spentCents) >= sessionBudgetCents(limitCents)
    ? -SESSION_MARGIN_CENTS
    : 0;
}

// Findings are saved from the agent's final report. Part of each limit is held
// back so a run that reaches it can still write that report.
export const reportsFindings = (run: Run) =>
  !run.nativeCheck && !run.fixCheck && !run.repair;

export function reportReserveCents(limitCents: number) {
  const budget = sessionBudgetCents(limitCents);
  return Math.min(
    50,
    Math.floor(budget / 2),
    Math.max(4, Math.round(budget * 0.15)),
  );
}

// Runs are checked about once a minute, so hold back more than one check.
export function reportReserveMs(run: Run) {
  const total = runLimits(run).minutes * 60000;
  const held = Math.min(180000, Math.max(100000, total * 0.15));
  return total > held * 3 ? held : 0;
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
