import { bugFinding } from "./bug-suggestions.ts";
import * as z from "zod";
import { findingDateFields } from "./finding-dates.ts";
import type { Finding, Run } from "./domain.ts";
import {
  summaryDays,
  type SummaryBug,
  type SummaryDays,
} from "./summary-days.ts";

export { SUMMARY_DAYS } from "./summary-days.ts";

export const workspaceSummaryQuerySchema = z
  .object({ timeZone: findingDateFields.timeZone })
  .strict();

export type WorkspaceSummary = SummaryDays;

// The summary for records already in memory: local and demo workspaces.
// workspaceSummary in workspace-summary-store.ts reads the same from Postgres.
// Pass findings through findingResolutions first. Keep the two in step.
export function summarizeWorkspace(
  findings: Finding[],
  runs: Pick<Run, "createdAt" | "repair">[],
  closedStates: string[],
  timeZone = "UTC",
  now = new Date(),
): WorkspaceSummary {
  return summaryDays(
    summaryBugs(findings, closedStates),
    runs.filter((run) => !run.repair).map((run) => run.createdAt),
    timeZone,
    now,
  );
}

// The bugs the summary counts, with the instants it groups by day.
export function summaryBugs(
  findings: Finding[],
  closedStates: string[],
): SummaryBug[] {
  return findings.filter(bugFinding).map((finding) => {
    const fixed = finding.resolution === "fixed" && finding.fixedAt;
    const ended =
      fixed ||
      (closedStates.includes(finding.queueState || "triage") &&
        (finding.updatedAt || finding.createdAt));
    return {
      created: finding.createdAt,
      fixed: !!fixed,
      ended: ended || undefined,
      high: finding.severity === "high" || finding.severity === "critical",
    };
  });
}
