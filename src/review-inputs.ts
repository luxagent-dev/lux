import * as z from "zod";
import { githubRepositoryPattern } from "./github-issue-draft.ts";
export const reviewRepositorySchema = z
  .object({
    installationId: z.number().int().positive().safe(),
    repository: z.string().regex(githubRepositoryPattern),
  })
  .strict();
export const reviewRepositoriesSchema = reviewRepositorySchema
  .omit({ repository: true })
  .extend({ page: z.number().int().min(1).max(100).default(1) });
const revision = z.string().regex(/^[a-f0-9]{40}$/);
export const reviewSearchSchema = reviewRepositorySchema
  .extend({
    page: z.number().int().min(1).max(100).default(1),
    number: z.number().int().positive().safe().optional(),
    changes: z
      .object({ sha: revision, page: z.number().int().min(1).max(150) })
      .strict()
      .optional(),
  })
  .refine((v) => !v.changes || v.number, "Choose a pull request.");
export const reviewDecisionSchema = reviewRepositorySchema
  .extend({
    number: z.number().int().positive().safe(),
    sha: revision,
    targetBranch: z.string().min(1).max(1024).optional(),
    action: z.enum([
      "ready",
      "merge",
      "deny",
      "changes",
      "request_changes",
      "approve",
      "comment",
    ]),
    location: z
      .object({
        path: z.string().min(1).max(1024),
        line: z.number().int().positive().safe(),
        side: z.enum(["LEFT", "RIGHT"]),
      })
      .strict()
      .optional(),
    feedback: z.string().trim().min(1).max(2000).optional(),
    requestId: z.string().uuid(),
  })
  .refine(
    (v) => !v.location || v.action === "comment",
    "Only comments can have a line.",
  )
  .refine(
    (v) =>
      !["changes", "request_changes", "comment"].includes(v.action) ||
      v.feedback,
    "Enter the change you need.",
  );

export function reviewFeedback(body: string, sha: string) {
  const prefix = `Changes requested for commit ${sha}:\n\n`;
  if (!body.startsWith(prefix)) return null;
  const feedback = body
    .slice(prefix.length)
    .replace(/\n\n<!-- lux-review:[a-f0-9]{64} -->$/, "")
    .trim();
  return feedback && feedback.length <= 2000 ? feedback : null;
}
