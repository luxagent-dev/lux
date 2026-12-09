import { bugFinding } from "./bug-suggestions.ts";
import * as z from "zod";
import { findingDateFields } from "./finding-dates.ts";
import type { Finding, Run } from "./domain.ts";

export const SUMMARY_DAYS = 30;
export const workspaceSummaryQuerySchema = z
  .object({ timeZone: findingDateFields.timeZone })
  .strict();

export type WorkspaceSummary = {
  timeZone: string;
  // Bugs still open now, and how many of them are high or critical.
  openBugs: number;
  openHigh: number;
  // One entry per calendar day in timeZone, oldest first, ending today.
  days: {
    date: string;
    // Bugs first found, and bugs a fix check passed for, on this day.
    found: number;
    fixed: number;
    // Bugs open when the day ended.
    open: number;
    // Test runs started on this day.
    runs: number;
  }[];
};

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
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const dayOf = (value: string | Date) => format.format(new Date(value));
  const today = Date.parse(`${dayOf(now)}T00:00:00Z`);
  const bugs = findings.filter(bugFinding).map((finding) => {
    const fixed = finding.resolution === "fixed" && finding.fixedAt;
    const ended =
      fixed ||
      (closedStates.includes(finding.queueState || "triage") &&
        (finding.updatedAt || finding.createdAt));
    return {
      created: dayOf(finding.createdAt),
      fixed: !!fixed,
      ended: ended ? dayOf(ended) : undefined,
      high: finding.severity === "high" || finding.severity === "critical",
    };
  });
  const started = runs
    .filter((run) => !run.repair)
    .map((run) => dayOf(run.createdAt));
  const days = Array.from({ length: SUMMARY_DAYS }, (_, index) => {
    const date = new Date(today - (SUMMARY_DAYS - 1 - index) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    return {
      date,
      found: bugs.filter((bug) => bug.created === date).length,
      fixed: bugs.filter((bug) => bug.fixed && bug.ended === date).length,
      open: bugs.filter(
        (bug) => bug.created <= date && (!bug.ended || bug.ended > date),
      ).length,
      runs: started.filter((day) => day === date).length,
    };
  });
  return {
    timeZone,
    openBugs: days.at(-1)!.open,
    openHigh: bugs.filter((bug) => !bug.ended && bug.high).length,
    days,
  };
}
