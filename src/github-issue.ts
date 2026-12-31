import { messageLinks } from "./message-links.ts";
import { appOrigin } from "./agent-oauth.ts";
import { ensure, UserError, type Finding, type Project } from "./domain.ts";
import { findingReportFields } from "./finding-report.ts";
import { projectRepository } from "./repository-address.ts";
import { isPrivateFinding } from "./shared-finding.ts";
import type { Storage } from "./storage.ts";
import {
  githubIssueRepository,
  type GithubIssueReport,
} from "./github-issue-draft.ts";

export function githubIssueRestriction(
  project: Project | undefined,
  finding?: Finding,
) {
  return project?.privateRepository || (finding && isPrivateFinding(finding))
    ? { privateRepository: (project && projectRepository(project)) ?? "" }
    : {};
}

export async function githubIssueReport(
  store: Storage,
  id: string,
): Promise<GithubIssueReport> {
  const finding = await store.get("finding", id);
  ensure(
    ["confirmed", "suspected"].includes(finding.status) && !finding.duplicateOf,
    "Only an original finding can be sent to GitHub.",
    409,
  );
  let project: Project | undefined;
  try {
    project = await store.get("project", finding.projectId);
  } catch (error) {
    if (!(error instanceof UserError && error.status === 404)) throw error;
  }
  const safe = findingReportFields(finding);
  const links = await messageLinks(appOrigin(), "github");
  const sourceUrl = links.url("finding", finding.id);
  const repository = [
    project?.repairSettings?.repository,
    project?.sourceRepository,
    project && projectRepository(project),
    ...(project?.references || []),
  ].flatMap((value) => {
    const parsed = value && githubIssueRepository(value);
    return parsed ? [parsed] : [];
  })[0];
  const body = [
    `**${safe.title}**`,
    `Severity: ${safe.severity[0]!.toUpperCase() + safe.severity.slice(1)}`,
    safe.impact ? `### Impact\n\n${safe.impact}` : "",
    `Surface: ${safe.surface}`,
    `### Expected\n\n${safe.expected}`,
    `### Actual\n\n${safe.actual}`,
    `### Reproduction steps\n\n${safe.steps}`,
    safe.rootCause ? `### Root cause\n\n${safe.rootCause}` : "",
    // GitHub shows the lines behind a link to a commit.
    safe.sourceCode
      ? `### Code\n\n${safe.sourceCode.map(({ url }) => url).join("\n\n")}`
      : "",
    safe.suggestedFix ? `### Suggested fix\n\n${safe.suggestedFix}` : "",
    safe.note ? `### Team note\n\n${safe.note}` : "",
    `Verification: ${safe.verification || "Independently reproduced by Lux."}`,
    `[View finding in Lux](${sourceUrl})`,
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    repository,
    title: safe.title,
    body,
    sourceUrl,
    ...githubIssueRestriction(project, finding),
  };
}
