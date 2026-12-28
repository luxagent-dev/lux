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

/** The address that someone typed in a chat. "owner/name" is a repository on
 * GitHub, because no owner has a dot in its name. Without http:// or https://,
 * it must look like a public address, because a typing mistake would start a
 * paid run. */
export function typedAddress(text: string) {
  const value = text.trim().replace(/^<|>$/g, "");
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  const address = /^[\w-]+\/[\w.-]+$/.test(value)
    ? repositoryUrl(value)
    : withScheme
      ? value
      : `${/^localhost\b/i.test(value) ? "http" : "https"}://${value}`;
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (!url?.hostname) return undefined;
  // GitHub itself is no app that Lux tests.
  if (/^(?:www\.)?github\.com$/.test(url.hostname) && !repositoryAt(url.href))
    return undefined;
  return withScheme ||
    url.hostname === "localhost" ||
    /\.[^.]*[a-z][^.]*$/.test(url.hostname)
    ? url
    : undefined;
}
export const typedAddressMessage =
  "Use a GitHub repository, such as owner/repository, or an app address, such as https://staging.example.com.";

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

// A cut must not leave half of an emoji, which the database refuses.
const cut = (name: string, length: number) =>
  name.slice(0, length).replace(/[\ud800-\udbff]$/, "");

// The name with a number, within the 200 characters that a name may have.
const numbered = (name: string, number: number) =>
  number === 1 ? cut(name, 200) : `${cut(name, 190)} ${number}`;

/** The name, or the name with the next free number when it is taken. */
export function freeName(name: string, taken: readonly string[]) {
  const used = new Set(taken.map((value) => value.toLowerCase()));
  for (let number = 1; ; number++) {
    const next = numbered(name, number);
    if (!used.has(next.toLowerCase())) return next;
  }
}

const automaticName = (name: string, repository: string) =>
  name === DEFAULT_AGENT_NAME ||
  name.toLowerCase() === repository.toLowerCase();

const nameFor = (repository: string, branch?: string | null) =>
  branch ? `${repository} (${branch})` : repository;

/** Whether Lux gave this name to an agent of the repository and branch. */
function generatedName(
  name: string,
  repository: string,
  branch?: string | null,
) {
  // Lux counts up from 2. A longer number, such as a year, is a person's.
  const number = Number(/ ([2-9]|[1-9]\d)$/.exec(name)?.[1] ?? 1);
  return [1, number].some(
    (value) =>
      numbered(nameFor(repository, branch), value).toLowerCase() ===
      name.toLowerCase(),
  );
}

type Named = { name: string; task: string; branch?: string | null };
type Target = { id?: string; origin: string };

/** A repository's new agent needs no task and no name from a person. Lux decides
 * where to look, and the name says which repository and branch it reads. */
export function repositoryAgent<T extends Named>(
  agent: T,
  project: Target,
  agents: readonly { name: string; projectId: string }[],
): T {
  const repository = projectRepository(project);
  if (!repository) return agent;
  return {
    ...agent,
    task: agent.task === DEFAULT_TEST.task ? INVESTIGATION_TASK : agent.task,
    name: automaticName(agent.name, repository)
      ? freeName(
          nameFor(repository, agent.branch),
          agents
            .filter((item) => item.projectId === project.id)
            .map((item) => item.name),
        )
      : agent.name,
  };
}

/** Whether saving `agent` as a new one would only repeat `saved`. */
export function repeatsAgent(saved: Named, agent: Named, project: Target) {
  const repository = projectRepository(project);
  return (
    saved.task === repositoryAgent(agent, project, []).task &&
    (saved.branch ?? null) === (agent.branch ?? null) &&
    (repository && automaticName(agent.name, repository)
      ? generatedName(saved.name, repository, agent.branch)
      : saved.name === agent.name)
  );
}

/** An edited agent. A name and a task that Lux wrote follow what the agent now
 * reads; those of a person stay. `agents` leaves out the agent itself. */
export function editedAgent<T extends Named>(
  agent: T,
  project: Target,
  before: Named & { project: Target },
  agents: readonly { name: string; projectId: string }[],
): T {
  const left = projectRepository(before.project);
  const kept =
    before.project.origin === project.origin &&
    (before.branch ?? null) === (agent.branch ?? null);
  const follows =
    !!left &&
    agent.name === before.name &&
    generatedName(before.name, left, before.branch);
  if (follows && kept)
    return {
      ...repositoryAgent(agent, project, []),
      name: before.name,
    };
  if (projectRepository(project))
    return repositoryAgent(
      follows ? { ...agent, name: DEFAULT_AGENT_NAME } : agent,
      project,
      agents,
    );
  return {
    ...agent,
    ...(follows
      ? {
          name: freeName(
            targetName(project.origin),
            agents
              .filter((item) => item.projectId === project.id)
              .map((item) => item.name),
          ),
        }
      : {}),
    task:
      left && agent.task === INVESTIGATION_TASK
        ? DEFAULT_TEST.task
        : agent.task,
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
