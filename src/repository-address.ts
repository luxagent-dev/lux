import { githubIssueRepository } from "./github-issue-draft.ts";
import { INVESTIGATION_TASK } from "./test-defaults.ts";

// A project investigates either a running app or a GitHub repository. Its
// origin says which: a repository's origin keeps the owner and name.
export const repositoryUrl = (repository: string) =>
  `https://github.com/${repository}`;

/** The repository a web address belongs to, and the path of the page inside it. */
export function repositoryPage(address: string) {
  if (!URL.canParse(address)) return undefined;
  const url = new URL(address);
  if (
    !/^https?:$/.test(url.protocol) ||
    !/^(?:www\.)?github\.com$/.test(url.hostname) ||
    url.port
  )
    return undefined;
  const [owner, name, ...page] = url.pathname.split("/").filter(Boolean);
  const repository =
    owner && name && githubIssueRepository(repositoryUrl(`${owner}/${name}`));
  return repository ? { repository, page: page.join("/") } : undefined;
}

/** What a page such as tree/next opens: a branch, a tag or a commit, and perhaps
 * a folder in it. */
export function treePath(page = "") {
  const path = /^tree\/(.+)$/.exec(page)?.[1];
  try {
    return path && decodeURIComponent(path);
  } catch {
    return undefined;
  }
}

export const repositoryAt = (address: string) =>
  repositoryPage(address)?.repository;

/** The repository this project investigates, or nothing for a running app. */
export function projectRepository(project: { origin: string }) {
  const repository = repositoryAt(project.origin);
  return repository && project.origin === repositoryUrl(repository)
    ? repository
    : undefined;
}

/** Whether an address opens the repository itself and not a page inside it. */
export const opensRepository = (address: string) =>
  repositoryPage(address)?.page === "" && !/[?#]/.test(address);

/** A repository's owner and name, or an app's host. */
export const targetName = (origin: string) =>
  projectRepository({ origin }) ?? new URL(origin).host;

export const wholeRepositoryMessage =
  "Use the repository's own address, such as https://github.com/owner/repository.";

/** The project that a typed address means. A link to a page inside a repository
 * means none: a command has no plan that shows what would be left out. */
export function commandTarget(url: URL) {
  const repository = repositoryAt(url.href);
  if (!repository) return { origin: url.origin, name: url.hostname };
  return opensRepository(url.href)
    ? {
        origin: repositoryUrl(repository),
        name: repository,
        task: INVESTIGATION_TASK,
      }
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
