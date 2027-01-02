import { testsSite, type RequestFn, type RunSummary } from "./model.ts";

// How long a read started ahead of its page stays usable.
export const EARLY_READ_MS = 10000;
const EARLY_READS_KEPT = 24;

/**
 * Reads started before the page that needs them asks: when someone rests on
 * its link, presses it, or the address changes. Each answer serves one reader,
 * within EARLY_READ_MS. After that the page asks again as usual.
 */
export class EarlyReads {
  private reads = new Map<string, { at: number; read: Promise<unknown> }>();

  private fresh(path: string, now: number) {
    const early = this.reads.get(path);
    if (early && now - early.at < EARLY_READ_MS) return early;
    this.reads.delete(path);
    return undefined;
  }
  /** Starts a read unless a recent one of the same address is waiting. */
  start(path: string, load: () => Promise<unknown>, now = Date.now()) {
    if (this.fresh(path, now)) return;
    // A failed early read is not an error yet: its reader asks again.
    this.reads.set(path, { at: now, read: load().catch(() => undefined) });
    if (this.reads.size > EARLY_READS_KEPT)
      this.reads.delete(this.reads.keys().next().value!);
  }
  /** The waiting read, left for its reader. Undefined answers mean it failed. */
  peek<T>(path: string, now = Date.now()) {
    return this.fresh(path, now)?.read as Promise<T | undefined> | undefined;
  }
  /** The waiting read, for the one reader that takes it. */
  take<T>(path: string, now = Date.now()) {
    const read = this.peek<T>(path, now);
    this.reads.delete(path);
    return read;
  }
  /** After a change, what was read before it may be out of date. */
  clear() {
    this.reads.clear();
  }
}

const PAGES_KEPT = 40;

/**
 * The runs and findings a person has opened, as last read. Going back to one
 * shows it at once while it is read again. A change forgets them all, since it
 * can alter any of them.
 */
export class KeptPages {
  private pages = new Map<string, unknown>();
  get<T>(path: string) {
    return this.pages.get(path) as T | undefined;
  }
  set(path: string, value: unknown) {
    this.pages.delete(path);
    this.pages.set(path, value);
    if (this.pages.size > PAGES_KEPT)
      this.pages.delete(this.pages.keys().next().value!);
  }
  private cleared = 0;
  clear() {
    this.pages.clear();
    this.cleared++;
  }
  /**
   * Called before a read starts. The answer is kept through what this
   * returns, and only while nothing has changed since the read began.
   */
  reading() {
    const began = this.cleared;
    return (path: string, value: unknown) => {
      if (began === this.cleared) this.set(path, value);
    };
  }
}

// Each open workspace has its own request function, and so has each sign-in.
// What one of them kept can never show in another.
const kept = new WeakMap<RequestFn, KeptPages>();
export function keptPagesOf(request: RequestFn) {
  let pages = kept.get(request);
  if (!pages) kept.set(request, (pages = new KeptPages()));
  return pages;
}

/**
 * Whether a request only reads. Searches are sent as POST, and saving that a
 * finding was read changes nothing these pages show.
 */
export const readsOnly = (method: string, path: string) =>
  method === "GET" ||
  (method === "POST" && path.split("?")[0]!.endsWith("/search")) ||
  (method === "PUT" && /^\/api\/findings\/[^/]+\/read$/.test(path));

// The addresses the pages read, so a read started early is the one they use.
export const findingPath = (id: string) => `/api/findings/${id}/queue`;
export const runPath = (id: string) => `/api/runs/${id}`;
export const runResultsPath = (runId: string) =>
  `/api/runs/${runId}?view=results`;
const FINDING_LOG_ROWS = 8;
export const findingLogPath = (runId: string, findingId: string) =>
  `/api/runs/${runId}/logs?findingId=${findingId}&limit=${FINDING_LOG_ROWS}`;
export const repairsPath = (projectId: string) =>
  `/api/projects/${projectId}/repairs`;
export const verificationPath = (projectId: string) =>
  `/api/projects/${projectId}/verification`;
export const linearContextPath = (findingId: string) =>
  `/api/findings/${findingId}/linear/context`;
export const findingTeamPath = (workspaceOwner: string) =>
  `/api/findings/team?workspaceOwner=${encodeURIComponent(workspaceOwner)}`;

// Where an agent's latest result is kept for its next visit.
export const agentLatestKey = (agentId: string) => `agent latest ${agentId}`;
/** The run whose result an agent's page shows: its latest test of the site. */
export const latestResultRun = (runs: RunSummary[]) =>
  (runs.find(testsSite) ?? runs[0])?.id;

/** What a finding's page reads besides the finding, known before it opens. */
export type FindingParents = {
  runId: string;
  projectId: string;
  workspaceOwner?: string;
  /** Whether the page offers Linear, and a fix, for a finding in this state. */
  linear: boolean;
  fix: boolean;
};
type ShownFinding = {
  id: string;
  runId: string;
  projectId: string;
  status: string;
  pullRequest?: unknown;
};

// The findings each workspace's lists have shown. A request function belongs
// to one sign-in and one workspace, so nothing crosses between them.
const shown = new WeakMap<RequestFn, Map<string, FindingParents>>();
const FINDINGS_REMEMBERED = 500;
export function rememberFindings(
  request: RequestFn,
  findings: ShownFinding[],
  workspaceOwner?: string,
) {
  let known = shown.get(request);
  if (!known) shown.set(request, (known = new Map()));
  for (const { id, runId, projectId, status, pullRequest } of findings) {
    known.delete(id);
    known.set(id, {
      runId,
      projectId,
      workspaceOwner,
      linear: ["confirmed", "suspected", "duplicate"].includes(status),
      fix: !pullRequest && ["confirmed", "suspected"].includes(status),
    });
  }
  while (known.size > FINDINGS_REMEMBERED)
    known.delete(known.keys().next().value!);
}
export const rememberedFinding = (request: RequestFn, id: string) =>
  shown.get(request)?.get(id);

/**
 * Everything a finding's page reads when it opens. Its run and project come
 * from the list that showed it; without them only the finding is read early.
 */
export function findingReads(id: string, parents?: FindingParents) {
  if (!parents) return [findingPath(id)];
  return [
    findingPath(id),
    runResultsPath(parents.runId),
    findingLogPath(parents.runId, id),
    ...(parents.fix ? [repairsPath(parents.projectId)] : []),
    ...(parents.linear ? [linearContextPath(id)] : []),
    ...(parents.workspaceOwner
      ? [findingTeamPath(parents.workspaceOwner)]
      : []),
  ];
}
