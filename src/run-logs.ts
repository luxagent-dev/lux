import type { Evidence, Finding } from "./domain.ts";
import { UserError } from "./user-error.ts";
import { describeEvidence } from "./evidence-description.ts";
import {
  RUN_LOG_STATUSES,
  runLogStatus,
  runLogQuery,
  type RunLogFilter,
  type RunLogQuery,
} from "./run-log-inputs.ts";

// One saved record of a run, described for reading and filtering. The dashboard,
// the API and the MCP tool all read a run's records through this module.
export type RunLogType =
  | "page"
  | "network"
  | "http"
  | "agent"
  | "report"
  | "file"
  | "other";
export type RunLogStatus = (typeof RUN_LOG_STATUSES)[number];
export { runLogStatus };
export type RunLog = {
  id: string;
  at: string;
  type: RunLogType;
  /** The request method, or the action in plain words. */
  verb: string;
  host?: string;
  path?: string;
  /** The control acted on, or the saved summary of an agent step. */
  target?: string;
  status?: number;
  /** Findings that cite this record. */
  findingIds: string[];
};
export type RunLogCounts = {
  type: Partial<Record<RunLogType, number>>;
  status: Partial<Record<RunLogStatus, number>>;
  method: Record<string, number>;
  host: Record<string, number>;
  linked: number;
};
export type RunLogPage = {
  /** Records saved for the run. */
  total: number;
  /** Records that match the filters. */
  matched: number;
  logs: RunLog[];
  nextCursor: string | null;
  /** Counts over the whole run, whatever the filters. */
  counts: RunLogCounts;
  /** Matching records over the whole run's time span. Null for an empty run. */
  timeline: RunLogTimeline | null;
};
export type RunLogTimeline = {
  from: string;
  to: string;
  /** Equal spans of time, oldest first. */
  bins: {
    count: number;
    /** Responses with a 4xx or 5xx status. */
    failed: number;
    /** Records a finding cites. */
    linked: number;
  }[];
};
export const RUN_LOG_BINS = 48;

const TYPES: Record<string, RunLogType> = {
  browser: "page",
  browser_network: "network",
  http: "http",
  trace: "agent",
  agent_report: "report",
  agent_artifact: "file",
  generated_file: "file",
};

type LogEvidence = Pick<
  Evidence,
  "id" | "createdAt" | "kind" | "action" | "observation" | "trace"
>;
type LogFinding = Pick<Finding, "id" | "evidenceIds">;

/** Describe a run's saved records, oldest first. */
export function runLogRecords(
  evidence: readonly LogEvidence[],
  findings: readonly LogFinding[],
): RunLog[] {
  const cited = new Map<string, string[]>();
  for (const finding of findings)
    for (const id of finding.evidenceIds || [])
      cited.set(id, [...(cited.get(id) || []), finding.id]);
  return (
    evidence
      // A fragment is one stored part of another record, not a record to read.
      .filter((item) => !item.trace?.fragmentOf)
      // Oldest first. Records saved in the same instant keep their saved order.
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((item) => {
        const type = TYPES[item.kind] || "other";
        const described = describeEvidence(item);
        // Query strings and fragments can carry tokens. Only the site and path
        // are described.
        let address: URL | undefined;
        try {
          if (typeof item.observation.url === "string")
            address = new URL(item.observation.url);
        } catch {
          // Not a web address: the record has no site or path.
        }
        const web = address && ["http:", "https:"].includes(address.protocol);
        const target =
          type === "agent"
            ? item.trace?.preview?.trim().slice(0, 300)
            : item.observation.targetLabel;
        return {
          id: item.id,
          at: item.createdAt,
          type,
          verb:
            type === "agent"
              ? item.trace?.name || described.action
              : described.action,
          ...(web ? { host: address!.host, path: address!.pathname } : {}),
          ...(target ? { target } : {}),
          ...(typeof item.observation.status === "number"
            ? { status: item.observation.status }
            : {}),
          findingIds: (cited.get(item.id) || []).sort(),
        };
      })
  );
}

export function runLogCounts(logs: readonly RunLog[]): RunLogCounts {
  const counts: RunLogCounts = {
    type: {},
    status: {},
    method: {},
    host: {},
    linked: 0,
  };
  const add = <K extends string>(group: Partial<Record<K, number>>, key: K) => {
    group[key] = (group[key] || 0) + 1;
  };
  for (const log of logs) {
    add(counts.type, log.type);
    const status = runLogStatus(log.status);
    if (status) add(counts.status, status);
    if (log.status !== undefined) add(counts.method, log.verb);
    if (log.host) add(counts.host, log.host);
    if (log.findingIds.length) counts.linked++;
  }
  return counts;
}

export function filterRunLogs(logs: readonly RunLog[], filter: RunLogFilter) {
  const words = (filter.search || "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return logs.filter((log) => {
    if (filter.type?.length && !filter.type.includes(log.type)) return false;
    if (filter.status?.length) {
      const status = runLogStatus(log.status);
      if (!status || !filter.status.includes(status)) return false;
    }
    if (filter.host?.length && !(log.host && filter.host.includes(log.host)))
      return false;
    if (
      filter.method?.length &&
      !(log.status !== undefined && filter.method.includes(log.verb))
    )
      return false;
    if (filter.findingId && !log.findingIds.includes(filter.findingId))
      return false;
    if (filter.linked && !log.findingIds.length) return false;
    if (!words.length) return true;
    const text = [
      log.verb,
      log.host,
      log.path,
      log.target,
      log.status,
      log.type,
    ]
      .filter((part) => part !== undefined)
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function runLogTimeline(
  logs: readonly RunLog[],
  matched: readonly RunLog[],
): RunLogTimeline | null {
  if (!logs.length) return null;
  const from = logs[0]!.at,
    to = logs[logs.length - 1]!.at;
  const start = Date.parse(from),
    span = Math.max(Date.parse(to) - start, 1);
  const bins = Array.from({ length: RUN_LOG_BINS }, () => ({
    count: 0,
    failed: 0,
    linked: 0,
  }));
  for (const log of matched) {
    const bin =
      bins[
        Math.min(
          RUN_LOG_BINS - 1,
          Math.max(
            0,
            Math.floor(((Date.parse(log.at) - start) / span) * RUN_LOG_BINS),
          ),
        )
      ]!;
    bin.count++;
    if ((log.status || 0) >= 400) bin.failed++;
    if (log.findingIds.length) bin.linked++;
  }
  return { from, to, bins };
}

/** One page of a run's records for the given web address query or tool query. */
export function runLogPage(
  evidence: readonly LogEvidence[],
  findings: readonly LogFinding[],
  query: RunLogQuery | Record<string, string>,
): RunLogPage {
  const { cursor, limit, ...filter } = runLogQuery.parse(query);
  const logs = runLogRecords(evidence, findings);
  const matched = filterRunLogs(logs, filter);
  let start = 0;
  if (cursor) {
    start = matched.findIndex((log) => log.id === cursor) + 1;
    if (!start)
      throw new UserError(
        "This cursor does not belong to these filters. Start again without a cursor.",
        400,
      );
  }
  const page = matched.slice(start, start + limit);
  return {
    total: logs.length,
    matched: matched.length,
    logs: page,
    nextCursor:
      start + limit < matched.length ? page[page.length - 1]!.id : null,
    counts: runLogCounts(logs),
    timeline: runLogTimeline(logs, matched),
  };
}
