import * as z from "zod";
export const knownFindingsSchema = z
  .object({
    findingId: z.string().uuid().optional(),
    surface: z.string().max(4000).optional(),
    query: z.string().max(300).optional(),
    cursor: z.number().int().min(0).max(1000000).optional(),
    revision: z.number().int().min(0).optional(),
  })
  .strict();
export type KnownFindingsQuery = z.infer<typeof knownFindingsSchema>;
export const verdictSchema = z
  .object({
    decision: z.enum(["confirmed", "rejected", "unresolved"]),
    explanation: z.string().min(1).max(4000),
    actual: z.string().min(1).max(4000).optional(),
    steps: z.string().min(1).max(4000).optional(),
    evidenceIds: z.array(z.string().uuid()).max(10),
    duplicateOf: z.string().uuid().optional(),
    duplicateReason: z.string().min(1).max(2000).optional(),
    knownFindingsRevision: z.number().int().min(0).optional(),
  })
  .strict();
export type FindingVerdict = z.infer<typeof verdictSchema>;
export const groupingSchema = z
  .object({
    duplicateOf: z.string().uuid().nullable(),
    reason: z.string().trim().min(1).max(2000),
  })
  .strict();
