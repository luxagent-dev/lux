import { githubIssueRepository } from "./github-issue-draft.ts";
import {
  DEFAULT_AGENT_NAME,
  DEFAULT_TEST,
  INVESTIGATION_TASK,
} from "./test-defaults.ts";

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

/** The name, or the name with the next free number when it is taken. */
export function freeName(name: string, taken: readonly string[]) {
  const used = new Set(taken.map((value) => value.toLowerCase()));
  for (let number = 1; ; number++) {
    const next =
      number === 1 ? name.slice(0, 200) : `${name.slice(0, 190)} ${number}`;
    if (!used.has(next.toLowerCase())) return next;
  }
}

const automaticName = (name: string, repository: string) =>
  name === DEFAULT_AGENT_NAME ||
  name.toLowerCase() === repository.toLowerCase();

/** A repository's new agent needs no task and no name from a person. Lux decides
 * where to look, and the name says which repository and branch it reads. */
export function repositoryAgent<
  T extends { name: string; task: string; branch?: string | null },
>(
  agent: T,
  project: { id?: string; origin: string },
  agents: readonly { name: string; projectId: string }[],
): T {
  const repository = projectRepository(project);
  if (!repository) return agent;
  return {
    ...agent,
    task: agent.task === DEFAULT_TEST.task ? INVESTIGATION_TASK : agent.task,
    name: automaticName(agent.name, repository)
      ? freeName(
          agent.branch ? `${repository} (${agent.branch})` : repository,
          agents
            .filter((item) => item.projectId === project.id)
            .map((item) => item.name),
        )
      : agent.name,
  };
}

/** What a person asked an agent to do. A repository's agent often has no such
 * task: then it holds one that Lux wrote, which is not worth showing. */
export const writtenTask = (task: string, project?: { origin: string }) =>
  project &&
  projectRepository(project) &&
  [INVESTIGATION_TASK, DEFAULT_TEST.task].includes(task.trim())
    ? undefined
    : task;

/** GitHub ignores capitals in a repository's address, so one project covers them. */
export function sameProjectOrigin(a: string, b: string) {
  return (
    a === b ||
    (!!projectRepository({ origin: a }) &&
      !!projectRepository({ origin: b }) &&
      a.toLowerCase() === b.toLowerCase())
  );
}

/** The running apps where Lux may check bugs found in a repository's code. */
export const runningApps = <
  T extends { origin: string; sourceRepository?: string | null },
>(
  projects: readonly T[],
  repository: string,
) =>
  projects.filter(
    (project) =>
      !projectRepository(project) &&
      project.sourceRepository?.toLowerCase() === repository.toLowerCase(),
  );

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
