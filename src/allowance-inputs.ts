import * as z from "zod";
export const allowanceSchema = z
  .object({
    concurrentRuns: z.number().int().min(1).max(20),
    monthlyCents: z.number().int().min(1).max(100000000),
  })
  .strict();

export const costReconciliationSchema = z
  .object({
    provider: z.enum(["fly", "openai", "anthropic", "google"]),
    periodStart: z.iso.date(),
    periodEnd: z.iso.date(),
    scope: z.string().trim().min(1).max(200),
    actualUsdMicros: z.number().int().min(0).max(1000000000000),
    source: z.string().trim().min(1).max(500),
  })
  .strict();

export const allowanceChangeSchema = allowanceSchema.extend({
  reason: z.string().trim().min(1).max(1000),
  applyToUserLimits: z.boolean().default(false),
});
