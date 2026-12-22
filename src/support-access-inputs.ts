import * as z from "zod";

export const supportAccessSchema = z
  .object({ hours: z.number().int().min(1).max(168).default(24) })
  .strict();

// What support can open in a shared run: the same reads the owner has.
export const supportViews = [
  "run",
  "diagnostics",
  "logs",
  "trace",
  "files",
  "evidence",
  "screenshot",
] as const;
export const supportReadQuery = z
  .object({
    view: z.enum(supportViews).default("run"),
    evidenceId: z.uuid().optional(),
    after: z.string().max(200).optional(),
    cursor: z.string().max(200).optional(),
  })
  .strict()
  .refine(
    (query) =>
      !!query.evidenceId === ["evidence", "screenshot"].includes(query.view),
    "Send evidenceId with view=evidence or view=screenshot only.",
  );
