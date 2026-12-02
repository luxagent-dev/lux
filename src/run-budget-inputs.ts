import { z } from "zod";
import type { Run } from "./domain.ts";
import { runLimits } from "./run-limits.ts";

export const runBudgetSchema = z
  .object({
    requestId: z.string().uuid(),
    expectedMaxCostCents: z.number().int().min(1).max(100000),
    maxCostCents: z.number().int().min(1).max(100000),
    resume: z.boolean().default(true),
  })
  .strict();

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
