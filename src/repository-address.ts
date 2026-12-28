import { githubIssueRepository } from "./github-issue-draft.ts";

// A project investigates either a running app or a GitHub repository. Its
// origin says which: a repository's origin keeps the owner and name.
export const repositoryUrl = (repository: string) =>
  `https://github.com/${repository}`;

/** The repository a web address belongs to, also for a page inside it. */
export function repositoryAt(address: string) {
  const [owner, name] =
    /^https:\/\/github\.com\/+([^?#]+)/i.exec(address)?.[1]!.split("/") ?? [];
  return owner && name
    ? githubIssueRepository(repositoryUrl(`${owner}/${name}`))
    : undefined;
}

/** The repository this project investigates, or nothing for a running app. */
export function projectRepository(project: { origin: string }) {
  const repository = repositoryAt(project.origin);
  return repository && project.origin === repositoryUrl(repository)
    ? repository
    : undefined;
}

/** GitHub ignores capitals in a repository's address, so one project covers them. */
export function sameProjectOrigin(a: string, b: string) {
  return (
    a === b ||
    (!!projectRepository({ origin: a }) &&
      !!projectRepository({ origin: b }) &&
      a.toLowerCase() === b.toLowerCase())
  );
}

export const codeUrl = (
  repository: string,
  revision: string,
  path: string,
  lines?: { startLine: number; endLine: number },
) =>
  `${repositoryUrl(repository)}/blob/${[...revision.split("/"), ...path.split("/")].map(encodeURIComponent).join("/")}${
    lines
      ? `#L${lines.startLine}${lines.endLine > lines.startLine ? `-L${lines.endLine}` : ""}`
      : ""
  }`;
