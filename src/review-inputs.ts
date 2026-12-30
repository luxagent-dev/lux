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
export const reviewSearchSchema = reviewRepositorySchema.extend({
  page: z.number().int().min(1).max(100).default(1),
  number: z.number().int().positive().safe().optional(),
});
export const reviewDecisionSchema = reviewRepositorySchema
  .extend({
    number: z.number().int().positive().safe(),
    sha: z.string().regex(/^[a-f0-9]{40}$/),
    action: z.enum(["ready", "merge", "deny", "changes"]),
    feedback: z.string().trim().min(1).max(2000).optional(),
    requestId: z.string().uuid(),
  })
  .refine(
    (v) => v.action !== "changes" || v.feedback,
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
