import type { TokenCreator } from "../src/service-account-inputs.ts";
import { isSearchPath } from "../src/page-address.ts";
import { dashboardAddress, replaceAddress, pushAddress } from "./address.ts";
import type { Execution } from "../src/execution.ts";
import { runFinished } from "../src/run-transitions.ts";
import { repeatBugFinding } from "../src/bug-suggestions.ts";
import type { RunDiagnostics } from "../src/run-diagnostics.ts";
import { reviewLocation, type ReviewLocation } from "../src/review-route.ts";
import type {
  Agent,
  Project,
  Run,
  Finding,
  Evidence,
  Activity,
  Coverage,
  Resource,
  UsageLedger,
} from "../src/domain.ts";

export const weekDays = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export type RunSummary = Pick<
  Run,
  | "id"
  | "agentId"
  | "state"
  | "stopReason"
  | "createdAt"
  | "completedAt"
  | "actions"
> & {
  projectId: string;
  projectName?: string;
  uncertainWrite?: boolean;
  // New bugs the run found: see newBugFinding.
  newBugs?: number;
  // Known bugs the run hit again: see repeatBugFinding.
  repeatBugs?: number;
  agentName: string;
  regressionResult?: "passed" | "failed" | "blocked" | "pending";
  // Set on runs that check or draft a fix instead of testing the site.
  fixCheck?: { findingId: string };
  fixResult?: Run["fixResult"];
  repairFindingId?: string;
  findingTitle?: string;
  repairResult?: Run["repairResult"];
  // The total budget the run paused at, while it waits for a higher one.
  budgetPauseCents?: number;
};

// Fix checks and drafted fixes run under an agent but don't test its site.
export const testsSite = (
  run: Pick<RunSummary, "fixCheck" | "repairFindingId">,
) => !run.fixCheck && !run.repairFindingId;

export type FindingSummary = Pick<
  Finding,
  | "id"
  | "runId"
  | "projectId"
  | "title"
  | "surface"
  | "status"
  | "createdAt"
  | "observedAt"
  | "verifiedAt"
  | "duplicateOf"
  | "duplicateReason"
  | "regressionOf"
> &
  Pick<
    Finding,
    | "resolution"
    | "fixRunId"
    | "fixedAt"
    | "occurrenceCount"
    | "lastObservedAt"
    | "latestOccurrenceId"
  > & {
    // Whether its run counts it as a new bug: see newBugFinding.
    newBug?: boolean;
  };

export interface State {
  investigationDraftKey?: string;
  permissions?: string[];
  role?: string;
  bounded?: boolean;
  history?: Record<string, { nextCursor: string | null }>;
  revision?: string;
  usage?: UsageLedger;
  hosted?: boolean;
  operator?: boolean;
  // The signed-in person, when they may mark runs as benchmarks.
  benchmarkAdmin?: { owner: string; csrf: string };
  // False on a password server, which has one owner and no invitations,
  // single sign-on or directory sync.
  // Who signs people in. Clerk-only workspace features hide on "local".
  identity?: "clerk" | "local";
  prepaid?: boolean;
  localTargets?: boolean;
  availableExecutions?: Execution[];
  connectors?: import("../src/connector-inputs.ts").ConnectorView[];
  allowedModels?: import("../src/models.ts").ModelId[];
  ready?: boolean;
  csrf: string;
  model: string;
  defaultModel?: string;
  keyPresent: boolean;
  billingKeys?: import("../src/provider-key-storage.ts").SavedProviderKey[];
  providerKeys?: Record<
    string,
    { configured: boolean; validated: boolean; updatedAt: string | null }
  >;
  projects: Project[];
  agents: Agent[];
  runs: RunSummary[];
  findings: FindingSummary[];
  savedCredentials?: Record<string, string[]>;
}

export interface Detail {
  // Matches GET /api/runs/:id/revision when the detail was read.
  revision?: string;
  diagnostics?: RunDiagnostics;
  evidenceExpired?: boolean;
  cost?: CostReport;
  sessionsStarted?: number;
  worker?: {
    state: string;
    error?: string | null;
    expires_at: string;
    heartbeat_at?: string | null;
  } | null;
  run: Run;
  events: Activity[];
  evidence: Evidence[];
  findings: Finding[];
  coverage: Coverage[];
  resources: Resource[];
}

// GET /api/runs/:id?view=results: what the run found.
export type RunResults = Pick<
  Detail,
  "run" | "findings" | "evidence" | "evidenceExpired"
>;

export interface CostReport {
  externalWorker?: boolean;
  prepaid?: {
    reservedMicros: number;
    chargedMicros: number | null;
    uncoveredMicros: number;
    settledAt: string | null;
  };
  currency: "USD";
  status: "pending" | "incomplete" | "estimated";
  model: { estimatedMicros: number; payer: "customer" | "lux" };
  worker: {
    estimatedMicros: number;
    payer: "customer" | "lux";
    chargedMinutes: number;
  };
  sandbox?: { estimatedMicros: number; payer: "customer" | "lux" };
  totalEstimatedMicros: number;
  markupPercent?: number;
  tokens: { input: number; cachedInput: number; output: number };
  modelUsage: {
    sessionId: string;
    turnId: string | null;
    phase: string;
    model: string;
    state: string;
    tokens: {
      input: number | null;
      cachedInput: number | null;
      output: number | null;
      reasoning: number | null;
    };
    estimatedMicros: number | null;
    priceVersion: string | null;
  }[];
  workerAttempts: {
    attemptId: string;
    machineId: string | null;
    startedAt: string | null;
    stoppedAt: string | null;
    region: string | null;
    size: string | null;
    priceVersion: string | null;
    nanosPerSecond: number | null;
    estimatedMicros: number | null;
    chargedMinutes: number | null;
  }[];
  unknown: string[];
  meteringUnknown: boolean;
  budgetMicros: number | null;
  budgetKind?: "projected" | null;
}

export interface AccountCost {
  currency: "USD";
  bySource: {
    month: string;
    sources: {
      source: string;
      runs: number;
      modelEstimatedMicros: number;
      workerEstimatedMicros: number;
      sandboxEstimatedMicros: number;
    }[];
  };
  monthly: {
    month: string;
    modelEstimatedMicros: number;
    workerEstimatedMicros: number;
    sandboxEstimatedMicros: number;
  };
  alert: { thresholdCents: number | null; alertedMonth: string | null };
  modelEstimatedMicros: number;
  workerEstimatedMicros: number;
  unknownSessions: number;
  pendingSessions: number;
  unknownAttempts: number;
  pendingAttempts: number;
  reconciliations: {
    provider: "fly" | import("../src/models.ts").ProviderId;
    period_start: string;
    period_end: string;
    scope: string;
    actual_usd_micros: number;
    period_estimated_usd_micros: number | null;
    unallocated_usd_micros: number | null;
    source: string;
    recorded_at: string;
  }[];
}
export type FindingQueueItem = Finding & {
  repairProgress?: ReturnType<
    typeof import("../src/finding-repair-progress.ts").repairProgress
  >;
  projectName: string;
  readAt?: string;
  hasRecording?: boolean;
  observationCount?: number;
};
export type FindingQueue = {
  matchingSelectedIds?: string[];
  items: FindingQueueItem[];
  page: number;
  pageSize: number;
  total: number;
  /** How many of the total this person has not read. */
  unread: number;
  /** Open findings in the whole workspace, whatever the filters. */
  openCount: number;
  workflow: {
    key: string;
    name: string;
    category: "open" | "done" | "canceled";
  }[];
  projects: { id: string; name: string; origin: string; openCount: number }[];
  tags: string[];
};
export type FindingQueueHistoryItem = Pick<
  Finding,
  | "id"
  | "projectId"
  | "status"
  | "title"
  | "surface"
  | "createdAt"
  | "observedAt"
  | "duplicateOf"
  | "regressionOf"
  | "duplicateReason"
>;
export type FindingWorkspace = {
  slug?: string;
  owner: string;
  role: "owner" | "admin" | "member";
  name: string;
  current: boolean;
};
export type FindingQueueDetail = {
  workspaceOwner: string;
  canVerify: boolean;
  finding: FindingQueueItem;
  groupingFindings: FindingQueueHistoryItem[];
  workflow: {
    key: string;
    name: string;
    category: "open" | "done" | "canceled";
  }[];
  activity: {
    id: string;
    actorUserId: string;
    actor?: string;
    kind: string;
    fromValue?: unknown;
    toValue?: unknown;
    reason?: string;
    createdAt: string;
  }[];
  // Present after someone marks the finding fixed. See src/fix-request.ts.
  fixStatus?:
    | { state: "waiting_for_deploy" }
    | { state: "checking"; runId: string }
    | {
        state: "passed" | "still_broken" | "check_failed";
        runId: string;
        checkedAt: string;
      };
  // Whether a production deploy of the project starts fix checks.
  fixDeploys: boolean;
  fixWait?: "deployment" | "busy";
};

export interface Preflight {
  fixRule?: ReturnType<
    typeof import("../src/repair-rules.ts").effectiveFixRule
  >;
  billingAccount?: {
    id: string;
    revision?: number;
    name: string;
    provider: import("../src/models.ts").ProviderId;
    keys: import("../src/provider-key-storage.ts").SavedProviderKey[];
  };
  model?: import("../src/models.ts").ModelId;
  ready: boolean;
  checks: {
    label: string;
    status: "pass" | "warning" | "fail";
    detail: string;
  }[];
  reservation: {
    cents: number;
    maxCostCents?: number;
    remainingAfterRun?: number;
  };
}

export interface Account {
  evidenceRetention: { days: number };
  limits: { concurrent_runs: number; monthly_cents: number };
  allowance: { concurrent_runs: number; monthly_cents: number };
  reservedCents: number;
  usedCents: number;
}

export interface CustomerTest {
  id: string;
  name: string;
  expires_at: string;
  cleanup_requested_at: string | null;
  cleanup_completed_at: string | null;
}

export interface TokenRecord {
  id: string;
  name: string;
  scopes: string[];
  expires_at: string;
  revoked_at: string | null;
  // Only for the tokens of a service account.
  creators?: TokenCreator[];
  stopped?: boolean;
}

export interface AlertRecipient {
  id: string;
  email: string;
  state: "pending" | "expired" | "confirmed" | "unsubscribed";
  projects?: { id: string; name: string }[];
  createdAt: string;
  lastDeliveryAt?: string;
  lastDeliveryStatus?: "retrying" | "delivered" | "failed";
  lastError?: string;
}

export interface WebhookStatus {
  configured: boolean;
  kind?: "automation" | "github" | "slack" | "discord" | "email";
  target?: string;
  mentionId?: string;
  canMentionMe?: boolean;
  mentionsMe?: boolean;
  channelName?: string;
  workspaceName?: string;
  configurationUrl?: string;
  oauthManaged?: boolean;
  needsReconnect?: boolean;
  commandsStopped?: "unknown" | "left" | "billing" | "sso";
  updatedAt?: string;
  lastDeliveryAt?: string;
  lastDeliveryStatus?: "retrying" | "delivered" | "failed";
  lastError?: string;
}

export function newBugCounts(
  findings: Pick<FindingSummary, "runId" | "newBug">[],
) {
  const counts = new Map<string, number>();
  for (const finding of findings)
    if (finding.newBug)
      counts.set(finding.runId, (counts.get(finding.runId) ?? 0) + 1);
  return counts;
}

export function repeatBugCounts(
  findings: Pick<FindingSummary, "runId" | "status">[],
) {
  const counts = new Map<string, number>();
  for (const finding of findings)
    if (repeatBugFinding(finding))
      counts.set(finding.runId, (counts.get(finding.runId) ?? 0) + 1);
  return counts;
}

export type RequestFn = <T>(
  path: string,
  method?: string,
  data?: unknown,
  headers?: Record<string, string>,
  signal?: AbortSignal,
) => Promise<T>;

export const workspaceSections = [
  "connections",
  "agent-access",
  "api-tokens",
  "provider-keys",
  "credentials",
  "activity",
  "usage",
  "issue-tracking",
  "issue-access",
  "general",
  "members",
  "security",
  "service-accounts",
  "policies",
  "data",
  "audit",
  "connectors",
  "automatic-fixes",
  "code-checks",
  "review-merge",
  "verification",
  "triggers",
  "fix-preferences",
  "notifications",
  "profile",
] as const;
export type WorkspaceSection = (typeof workspaceSections)[number];

export type Route =
  | { name: "agents"; create?: boolean }
  | { name: "runs" | "findings" | "usage" | "checks" | "search" }
  | { name: "new-workspace"; step: "name" | "invite" }
  | { name: "workspace"; section: WorkspaceSection; detail?: string }
  | ({ name: "reviews" } & ReviewLocation)
  // A pull request test, by its own ID or its run's.
  | { name: "agent" | "run" | "finding" | "check"; id: string }
  // Every record saved from a run. A finding marks its own records.
  | { name: "logs"; id: string; finding?: string; record?: string };

const pages = [
  "agents",
  "runs",
  "findings",
  "reviews",
  "checks",
  "usage",
  "search",
] as const;

const workspaceAnchors = new Set<string>([
  ...pages,
  "feed",
  "agent",
  "run",
  "finding",
  "check",
  "logs",
  "new-workspace",
  "workspace",
]);

/** Whether a hash opens a signed-in page, not an anchor of the public site. */
export const isWorkspaceHash = (hash: string) =>
  workspaceAnchors.has(hash.replace(/^#/, "").split(/[?/]/, 1)[0]!);

export const routeFromHash = (hash: string): Route => {
  const [name, id] = hash.replace(/^#/, "").split("?", 1)[0]!.split("/");
  if (
    (name === "agent" ||
      name === "run" ||
      name === "finding" ||
      name === "check") &&
    id
  )
    return { name, id };
  if (name === "agents" && id === "create") return { name, create: true };
  if (name === "logs" && id) {
    const query = new URLSearchParams(hash.split("?")[1] || "");
    const part = (key: string) =>
      /^[a-f0-9-]{36}$/.test(query.get(key) || "")
        ? { [key]: query.get(key)! }
        : {};
    return { name, id, ...part("finding"), ...part("record") };
  }
  if (name === "new-workspace")
    return { name, step: id === "invite" ? "invite" : "name" };
  if (name === "workspace")
    return {
      name,
      detail:
        new URLSearchParams(hash.split("?")[1]).get("detail") || undefined,
      section: workspaceSections.includes(id as WorkspaceSection)
        ? (id as WorkspaceSection)
        : "general",
    };
  // #home, old #feed links and unknown anchors open the findings.
  return { name: pages.find((page) => page === name) ?? "findings" };
};

/** The hashes that routeFromHash opens as a page other than Findings. */
export const otherPageHash = new RegExp(
  `^#(?:(?:${pages.filter((page) => page !== "findings").join("|")}|new-workspace|workspace)(?:[/?]|$)|(?:agent|run|finding|check|logs)/[^/?])`,
);

/** Runs that go no further until someone acts: a budget pause or a block. */
export function waitingRuns(state: Pick<State, "runs" | "agents">) {
  const agents = new Set(state.agents.map((agent) => agent.id));
  const latest = new Set<string>();
  return [...state.runs]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .filter((run) => {
      const first = !latest.has(run.agentId);
      latest.add(run.agentId);
      return (
        (!!run.budgetPauseCents && !runFinished(run)) ||
        (run.state === "blocked" &&
          first &&
          agents.has(run.agentId) &&
          !run.repairFindingId)
      );
    });
}

export const routeFromLocation = (
  location: Pick<Location, "pathname" | "hash">,
): Route => {
  if (!location.hash && isSearchPath(location.pathname))
    return { name: "search" };
  const address =
    location === globalThis.window?.location
      ? dashboardAddress()
      : location.hash;
  const review = reviewLocation(
    address.startsWith("/") ? address : location.pathname,
  );
  return !address.startsWith("#") && review
    ? { name: "reviews", ...review }
    : routeFromHash(address);
};

export const navigate = (route: string, replace = false) => {
  if (!route.startsWith("/") && route !== "reviews") {
    if (dashboardAddress() === "#" + route) return;
    window.location.hash = route;
    return;
  }
  const url = route === "reviews" ? "/reviews" : route;
  if (
    window.location.pathname + window.location.search + window.location.hash ===
    url
  )
    return;
  if (dashboardAddress() === url) return;
  (replace ? replaceAddress : pushAddress)(url);
  window.dispatchEvent(new PopStateEvent("popstate"));
};

export const date = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

// "Today", "Yesterday", "Sunday, December 6", or with the year when it differs
// from this one. Heads one day of a list whose rows show only the time.
export const dayLabel = (value: string, now = new Date()) => {
  const when = new Date(value);
  const day = (offset: number) => {
    const other = new Date(now);
    other.setDate(other.getDate() - offset);
    return other.toDateString() === when.toDateString();
  };
  if (day(0)) return "Today";
  if (day(1)) return "Yesterday";
  return when.toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    ...(when.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
};
export const timeOfDay = (value: string) =>
  new Date(value).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });

// "Today, 8:51 AM", "Yesterday, 6:02 PM", "Dec 3, 2:10 PM", or with the year
// when it differs from this one.
export const relativeDate = (value: string, now = new Date()) => {
  const when = new Date(value);
  const time = when.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  const day = (offset: number) => {
    const other = new Date(now);
    other.setDate(other.getDate() - offset);
    return other.toDateString() === when.toDateString();
  };
  if (day(0)) return `Today, ${time}`;
  if (day(1)) return `Yesterday, ${time}`;
  return when.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    ...(when.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
};

export { terminalRun } from "../src/run-transitions.ts";

// Labels for a scope rule's purpose and write effect, as the editor names them.
export const scopePurposeLabels = { test: "Test", support: "Support" };
export const scopeEffectLabels = { resource: "Resource", session: "Session" };

// A name from the task's opening words, at most 80 characters. A longer task
// ends at a whole word with an ellipsis.
export function suggestedAgentName(task: string) {
  const text = task.trim().replace(/\s+/g, " ");
  if (text.length <= 80) return text || "New agent";
  const cut = text.slice(0, 79);
  const space = cut.lastIndexOf(" ");
  return (
    (space > 0 ? cut.slice(0, space) : cut).replace(/[\s,.;:-]+$/, "") + "…"
  );
}

export { describeEvidence } from "../src/evidence-description.ts";

// Money in summaries reads in cents; a cost that would round to $0.00 says so.
export function dollars(micros: number) {
  if (micros > 0 && micros < 5000) return "less than $0.01";
  return `$${(micros / 1000000).toFixed(2)}`;
}

// Cost breakdowns keep the estimate's precision.
export function exactDollars(micros: number) {
  return `$${(micros / 1000000).toFixed(micros < 1000000 ? 4 : 2)}`;
}

// Formats an ISO timestamp for <input type="datetime-local"> in browser local time.
export function localDateTimeInput(value?: string) {
  if (!value) return "";
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime())
    ? new Date(parsed.getTime() - parsed.getTimezoneOffset() * 60_000)
        .toISOString()
        .slice(0, 16)
    : "";
}
