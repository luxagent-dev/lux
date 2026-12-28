import * as z from "zod";
import {
  githubIssueRepository,
  githubIssueRepositoryMessage,
} from "./github-issue-draft.ts";

export const githubIssueRepositorySchema = z
  .string()
  .transform((value, context) => {
    const repository = githubIssueRepository(value);
    if (repository) return repository;
    context.addIssue({ code: "custom", message: githubIssueRepositoryMessage });
    return z.NEVER;
  });
export const githubIssueInputSchema = z
  .object({ repository: githubIssueRepositorySchema })
  .strict();
export const repositoryBranchesSchema = githubIssueInputSchema.extend({
  link: z
    .string()
    .max(1000)
    .optional()
    .describe(
      "What a GitHub link holds after /tree/: a branch, and perhaps a folder.",
    ),
});
