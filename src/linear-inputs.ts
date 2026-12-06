import * as z from "zod";
export const linearCreateSchema = z
  .object({ teamId: z.string().uuid().optional() })
  .strict();
export const linearLinkSchema = z
  .object({ issueId: z.string().uuid() })
  .strict();
export const linearFindingInputSchema = z.union([
  linearCreateSchema,
  linearLinkSchema,
]);
export const linearSearchSchema = z
  .object({ query: z.string().trim().min(3).max(100) })
  .strict();
export const linearProjectSchema = z
  .object({ teamId: z.string().uuid().nullable() })
  .strict();
