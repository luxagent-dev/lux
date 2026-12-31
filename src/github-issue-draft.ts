// Browser-safe GitHub issue drafting. Schemas live in github-issue-inputs.ts.
export const githubRepositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const githubIssueRepositoryMessage =
  "Use owner/repository or a GitHub repository URL.";

export const privateIssueMessage =
  "This finding is about a private repository. Its issue can only go to that repository.";

export type GithubIssueReport = {
  repository?: string;
  title: string;
  body: string;
  sourceUrl: string;
  /** The private repository this is about: only it may get the issue. */
  privateRepository?: string;
};
export type GithubIssueDraft = GithubIssueReport & {
  repository: string;
  url: string;
  bodyIncluded: boolean;
};

// owner/repository, or a github.com repository URL, to owner/repository.
export function githubIssueRepository(input: string): string | undefined {
  let value = input.trim();
  if (!value || value.length > 300) return undefined;
  if (value.startsWith("https://")) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return undefined;
    }
    if (
      url.hostname !== "github.com" ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return undefined;
    value = url.pathname.replace(/^\//, "").replace(/\/$/, "");
  }
  value = value.replace(/\.git$/, "");
  return value.length <= 140 &&
    githubRepositoryPattern.test(value) &&
    value.split("/").every((part) => part !== "." && part !== "..")
    ? value
    : undefined;
}

/** A finding about a private repository may only become an issue there. */
export const issueAllowedIn = (
  { privateRepository }: Pick<GithubIssueReport, "privateRepository">,
  repository: string,
) =>
  privateRepository === undefined ||
  privateRepository.toLowerCase() === repository.toLowerCase();

// The browser and read-only API use the same validated destination and URL limit.
// A long report remains complete in body; its URL carries a source link instead.
export function githubIssueDraft(
  report: GithubIssueReport,
  input: string,
): GithubIssueDraft {
  const repository = githubIssueRepository(input);
  if (!repository) throw new Error(githubIssueRepositoryMessage);
  if (!issueAllowedIn(report, repository)) throw new Error(privateIssueMessage);
  const url = new URL(`https://github.com/${repository}/issues/new`);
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
