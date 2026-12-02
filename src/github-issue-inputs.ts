import { z } from "zod";
import { reviewRepositorySchema } from "./review-inputs.ts";

export const githubIssueRepositorySchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .transform((value, context) => {
    if (value.startsWith("https://")) {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        context.addIssue({
          code: "custom",
          message: "Use owner/repository or a GitHub repository URL.",
        });
        return z.NEVER;
      }
      if (
        url.hostname !== "github.com" ||
        !!url.port ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      ) {
        context.addIssue({
          code: "custom",
          message: "Use owner/repository or a GitHub repository URL.",
        });
        return z.NEVER;
      }
      value = url.pathname.replace(/^\//, "").replace(/\/$/, "");
    }
    return value.replace(/\.git$/, "");
  })
  .pipe(reviewRepositorySchema.shape.repository.max(140))
  .refine(
    (value) => value.split("/").every((part) => part !== "." && part !== ".."),
    "Use owner/repository or a GitHub repository URL.",
  );
export const githubIssueInputSchema = z
  .object({ repository: githubIssueRepositorySchema })
  .strict();
export type GithubIssueReport = {
  repository?: string;
  title: string;
  body: string;
  sourceUrl: string;
};
export type GithubIssueDraft = GithubIssueReport & {
  repository: string;
  url: string;
  bodyIncluded: boolean;
};

// The browser and read-only API use the same validated destination and URL limit.
// A long report remains complete in body; its URL carries a source link instead.
export function githubIssueDraft(
  report: GithubIssueReport,
  input: string,
): GithubIssueDraft {
  const repository = githubIssueRepositorySchema.parse(input),
    url = new URL(`https://github.com/${repository}/issues/new`);
  url.search = new URLSearchParams({
    title: report.title.slice(0, 240),
    body: report.body,
  }).toString();
  const bodyIncluded = url.href.length <= 7500 && report.title.length <= 240;
  if (!bodyIncluded)
    url.searchParams.set(
      "body",
      `Paste the full report copied from Lux.\n\nLux finding: ${report.sourceUrl}`,
    );
  return { ...report, repository, url: url.href, bodyIncluded };
}
