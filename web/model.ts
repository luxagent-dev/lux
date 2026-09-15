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

export type RunSummary = Omit<Run, "snapshot" | "prompts" | "fixCheck"> & {
  projectId: string;
  agentName: string;
};

export interface State {
  usage?: UsageLedger;
  hosted?: boolean;
  localTargets?: boolean;
  ready?: boolean;
  csrf: string;
  model: string;
  keyPresent: boolean;
  projects: Project[];
  agents: Agent[];
  runs: RunSummary[];
  findings: Finding[];
  savedCredentials?: Record<string, string[]>;
}

export interface Detail {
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

export interface Preflight {
  ready: boolean;
  checks: {
    label: string;
    status: "pass" | "warning" | "fail";
    detail: string;
  }[];
  reservation: {
    minutes: number;
    actions: number;
    remainingAfterRun?: number;
  };
}

export interface Account {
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
  kind?: "automation" | "github" | "slack" | "discord";
  target?: string;
  updatedAt?: string;
  lastDeliveryAt?: string;
  lastDeliveryStatus?: "retrying" | "delivered" | "failed";
  lastError?: string;
}

export function confirmedFindingCounts(
  findings: Pick<Finding, "runId" | "status">[],
) {
  const counts = new Map<string, number>();
  for (const finding of findings)
    if (finding.status === "confirmed")
      counts.set(finding.runId, (counts.get(finding.runId) ?? 0) + 1);
  return counts;
}

export type RequestFn = <T>(
  path: string,
  method?: string,
  data?: unknown,
) => Promise<T>;

export type Route =
  | { name: "agents" | "runs" | "findings" }
  | { name: "agent" | "run" | "finding"; id: string };

export const routeFromHash = (hash: string): Route => {
  const [name, id] = hash.replace(/^#/, "").split("/");
  if ((name === "agent" || name === "run" || name === "finding") && id)
    return { name, id };
  if (name === "runs" || name === "findings") return { name };
  return { name: "agents" };
};

export const navigate = (route: string) => {
  window.location.hash = route;
};

export const date = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

export const terminalRun = (state: string) =>
  ["completed", "stopped", "failed"].includes(state);
