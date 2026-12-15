import type { Run, UsageLedger } from "../../src/domain.ts";
import { runFinished } from "../../src/run-transitions.ts";

// The demo's monthly spend. It has no other dependencies, so the homepage
// demo's static copy can show the same amount for the visitor's clock.

export const ACTIVE = [
  "queued",
  "running",
  "verifying",
  "pausing",
  "paused",
  "stopping",
  "cleaning",
  "blocked",
];

export type UsageRun = Pick<
  Run,
  "createdAt" | "state" | "completedAt" | "actions"
> & { snapshot: { agent: Pick<Run["snapshot"]["agent"], "maxCostCents"> } };

export function demoUsage(
  runs: UsageRun[],
  limits: { monthly_cents: number; concurrent_runs: number },
  now = new Date(),
): UsageLedger {
  const month = now.toISOString().slice(0, 7);
  const used = runs
    .filter((item) => item.createdAt.startsWith(month) && runFinished(item))
    .reduce(
      (total, item) => total + Math.max(1, Math.round(item.actions / 4)),
      0,
    );
  const held = runs
    .filter((item) => ACTIVE.includes(item.state))
    .reduce((total, item) => total + item.snapshot.agent.maxCostCents, 0);
  const active = runs.filter((item) => ACTIVE.includes(item.state)).length;
  return {
    month,
    reservedCents: held,
    usedCents: used,
    monthlyCents: limits.monthly_cents,
    remainingCents: Math.max(0, limits.monthly_cents - used - held),
    activeWorkers: active,
    activeRuns: active,
    concurrentRuns: limits.concurrent_runs,
  };
}
