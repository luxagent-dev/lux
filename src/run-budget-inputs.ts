import * as z from "zod";

export const runBudgetSchema = z
  .object({
    requestId: z.string().uuid(),
    expectedMaxCostCents: z.number().int().min(1).max(100000),
    maxCostCents: z.number().int().min(1).max(100000),
    resume: z.boolean().default(true),
  })
  .strict();
