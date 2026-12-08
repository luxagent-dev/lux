import type { Execution } from "../src/execution.ts";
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
  // New bugs the run found: see newBugFinding.
  newBugs?: number;
  agentName: string;
  regressionResult?: "passed" | "failed" | "blocked" | "pending";
  // Set on runs that check or draft a fix instead of testing the site.
  fixCheck?: { findingId: string };
  fixResult?: Run["fixResult"];
  repairFindingId?: string;
  repairResult?: Run["repairResult"];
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
  permissions?: string[];
  role?: string;
  bounded?: boolean;
  history?: Record<string, { nextCursor: string | null }>;
  revision?: string;
  usage?: UsageLedger;
  hosted?: boolean;
  operator?: boolean;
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
    provider: "fly" | "openai";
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
  projectName: string;
  readAt?: string;
  hasRecording?: boolean;
  observationCount?: number;
};
export type FindingQueue = {
  items: FindingQueueItem[];
  page: number;
  pageSize: number;
  total: number;
  workflow: {
    key: string;
    name: string;
    category: "open" | "done" | "canceled";
  }[];
  projects: { id: string; name: string; origin: string }[];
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
};

export interface Preflight {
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
    minutes: number;
    actions: number;
    maxCostCents?: number;
    remainingAfterRun?: number;
  };
}

export interface Account {
  evidenceRetention: { days: number };
  limits: { concurrent_runs: number; monthly_minutes: number };
  allowance: { concurrent_runs: number; monthly_minutes: number };
  reservedMinutes: number;
  usedMinutes: number;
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

export type RequestFn = <T>(
  path: string,
  method?: string,
  data?: unknown,
  headers?: Record<string, string>,
) => Promise<T>;

export const workspaceSections = [
  "general",
  "members",
  "security",
  "service-accounts",
  "policies",
  "data",
  "audit",
  "connectors",
] as const;
export type WorkspaceSection = (typeof workspaceSections)[number];

export type Route =
  | { name: "feed" | "agents" | "runs" | "findings" | "usage" }
  | { name: "new-workspace"; step: "name" | "invite" }
  | { name: "workspace"; section: WorkspaceSection }
  | ({ name: "reviews" } & ReviewLocation)
  | { name: "agent" | "run" | "finding"; id: string };

export const routeFromHash = (hash: string): Route => {
  const [name, id] = hash.replace(/^#/, "").split("?", 1)[0]!.split("/");
  if ((name === "agent" || name === "run" || name === "finding") && id)
    return { name, id };
  if (name === "new-workspace")
    return { name, step: id === "invite" ? "invite" : "name" };
  if (name === "workspace")
    return {
      name,
      section: workspaceSections.includes(id as WorkspaceSection)
        ? (id as WorkspaceSection)
        : "general",
    };
  if (
    name === "feed" ||
    name === "agents" ||
    name === "runs" ||
    name === "findings" ||
    name === "reviews" ||
    name === "usage"
  )
    return { name };
  return { name: "feed" };
};

export const routeFromLocation = (
  location: Pick<Location, "pathname" | "hash">,
): Route => {
  const review = reviewLocation(location.pathname);
  return !location.hash && review
    ? { name: "reviews", ...review }
    : routeFromHash(location.hash);
};

export const navigate = (route: string, replace = false) => {
  if (!route.startsWith("/") && route !== "reviews") {
    window.location.hash = route;
    return;
  }
  const url = route === "reviews" ? "/reviews" : route;
  if (
    window.location.pathname + window.location.search + window.location.hash ===
    url
  )
    return;
  window.history[replace ? "replaceState" : "pushState"](null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
};

export const date = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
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

export const suggestedAgentName = (task: string) =>
  task.trim().replace(/\s+/g, " ").slice(0, 80).trim() || "New agent";

// Describe only saved facts. An action or HTTP response does not prove a test passed.
export function describeEvidence(
  evidence: Pick<Evidence, "kind" | "action" | "observation">,
) {
  const { action, observation, kind } = evidence;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const verbs: Record<string, string> = {
    navigate: "Navigate",
    inspect: "Inspect page",
    accessibility: "Read page controls",
    click: "Click",
    fill: "Fill field",
    press: "Press key",
    reload: "Reload page",
    screenshot: "Capture screenshot",
    resize: "Resize window",
    scroll: "Scroll",
    hover: "Hover",
    select: "Select option",
    clipboard: "Read clipboard",
    tab: "Switch tab",
    close_tab: "Close tab",
  };
  const statusNames: Record<number, string> = {
    200: "OK",
    201: "Created",
    204: "No content",
    400: "Bad request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not found",
    429: "Too many requests",
    500: "Internal server error",
    502: "Bad gateway",
    503: "Service unavailable",
  };
  const error = text(observation.error);
  const status = observation.status;
  const contractResult = observation.contractChecks?.some(
    (check) => check.result === "mismatch",
  )
    ? "Contract mismatch · "
    : observation.contractChecks?.some((check) => check.result === "partial")
      ? "Contract partly checked · "
      : "";
  return {
    action:
      text(action.method) ||
      (kind === "computer" ? `Run ${text(action.program)}` : "") ||
      verbs[text(action.action)] ||
      text(action.action) ||
      (kind === "mcp" ? "Call tool" : "Recorded action"),
    target:
      text(observation.targetLabel) ||
      text(action.selector) ||
      text(action.url) ||
      text(observation.url) ||
      text(action.tool) ||
      "Target not saved",
    result: error
      ? `Failed: ${error}`
      : typeof status === "number"
        ? `${contractResult}HTTP ${status}${statusNames[status] ? ` · ${statusNames[status]}` : ""}`
        : typeof observation.exitCode === "number"
          ? `Exit code ${observation.exitCode}`
          : observation.blocked?.length
            ? `${observation.blocked.length} ${observation.blocked.length === 1 ? "request" : "requests"} blocked`
            : "",
  };
}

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
