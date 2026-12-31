import * as z from "zod";

// Shared by the server and the Limits page. No server imports.
export const platformLimitBounds = {
  concurrentRuns: 100,
  monthlyCents: 100000000,
  dailyCreditCents: 10000000,
} as const;
export type PlatformLimit = keyof typeof platformLimitBounds;
export const platformLimitNames: Record<PlatformLimit, string> = {
  concurrentRuns: "Runs at once",
  monthlyCents: "Spending each month",
  dailyCreditCents: "Lux credits in 24 hours",
};

const limit = (name: PlatformLimit) =>
  z.number().int().min(1).max(platformLimitBounds[name]).optional();
export const platformLimitChangeSchema = z
  .object({
    concurrentRuns: limit("concurrentRuns"),
    monthlyCents: limit("monthlyCents"),
    dailyCreditCents: limit("dailyCreditCents"),
    reason: z.string().trim().min(1).max(1000),
  })
  .strict()
  .refine(
    (input) =>
      input.concurrentRuns !== undefined ||
      input.monthlyCents !== undefined ||
      input.dailyCreditCents !== undefined,
    { message: "Choose a limit to change." },
  );
