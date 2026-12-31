import * as z from "zod";

export const tracker = z.enum(["lux", "linear", "jira", "github"]);
export const rule = z.enum(["manual", "high", "all"]);
export const issueSettingsInput = z
  .object({
    revision: z.string().uuid().nullable(),
    tracker,
    destination: z.string().max(200),
    connection: z.string().max(200),
    mode: rule,
  })
  .strict();
export const issueAccessInput = z
  .object({
    accessId: z.string().uuid(),
    revision: z.string().uuid(),
    allowed: z.boolean(),
  })
  .strict();
export const issuePreviewInput = z
  .object({ findingId: z.string().uuid() })
  .strict();
export const issueActionInput = issuePreviewInput.extend({
  preview: z.string().min(1).max(128),
  issueId: z.string().uuid().optional(),
});
export type IssueSettings = z.infer<typeof issueSettingsInput>;
export type Tracker = IssueSettings["tracker"];
export type Destination = Pick<
  IssueSettings,
  "tracker" | "destination" | "connection"
> & { label: string };
