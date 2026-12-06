import * as z from "zod";

export const cleanupAcknowledgementSchema = z
  .object({
    userId: z
      .string()
      .max(190)
      .regex(/^user_[A-Za-z0-9_-]+$/),
    runId: z.string().uuid(),
    resourceIds: z.array(z.string().uuid()).max(20).default([]),
    resolveUncertainWrite: z.boolean().default(false),
    confirmation: z.string().trim().min(20).max(2000),
  })
  .strict()
  .refine(
    (input) => input.resolveUncertainWrite || input.resourceIds.length > 0,
    "Identify resources or an uncertain write to acknowledge.",
  )
  .refine(
    (input) => new Set(input.resourceIds).size === input.resourceIds.length,
    "Resource IDs must be unique.",
  );
