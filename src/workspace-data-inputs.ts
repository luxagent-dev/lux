import * as z from "zod";
import { evidenceRetentionSchema } from "./domain.ts";
export const dataPrivacyInput = z
  .object({
    retainScreenshots: z.boolean().default(true),
    retainRecordings: z.boolean().default(true),
    retainGeneratedFiles: z.boolean().default(true),
    redactEmails: z.boolean().default(false),
  })
  .strict();
export const workspaceDataInput = dataPrivacyInput.extend({
  evidenceDays: evidenceRetentionSchema.shape.days,
});
export const workspaceDataUpdateInput = workspaceDataInput.extend({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
});
export type DataPrivacy = z.infer<typeof dataPrivacyInput>;
export type WorkspaceData = z.infer<typeof workspaceDataInput>;
export type WorkspaceDataView = WorkspaceData & { revision: string };
export const runDataDeletionInput = z
  .object({
    runId: z.uuid(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();
export const runDataRetryInput = z.object({}).strict();
export const dataPageInput = z
  .object({
    cursor: z
      .string()
      .regex(/^\d{1,19}$/)
      .refine((value) => BigInt(value) <= 9223372036854775807n)
      .optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();
