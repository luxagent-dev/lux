import type { Run } from "./domain.ts";
type RunSummary = Pick<
  Run,
  "state" | "createdAt" | "fixResult" | "repairResult" | "uncertainWrite"
> & {
  repairFindingId?: string;
  fixCheck?: { findingId: string };
  regressionResult?: string;
  newBugs?: number;
  repeatBugs?: number;
};

export const historyTypes = ["Scan", "Verify", "Fix"] as const;
export const historyStates = [
  "queued",
  "running",
  "verifying",
  "pausing",
  "paused",
  "stopping",
  "cleaning",
  "completed",
  "stopped",
  "blocked",
  "failed",
] as const;
export const historyResults = [
  "Bugs found",
  "No bugs found",
  "Bug still present",
  "Fix verified",
  "PR opened",
  "Inconclusive",
] as const;
export type RunHistoryFilters = {
  runType?: string;
  runState?: string;
  runResult?: string;
  startedFrom?: string;
  startedBefore?: string;
};

export function historyType(run: RunSummary) {
  if (run.repairFindingId) return "Fix";
  return run.fixCheck || run.regressionResult ? "Verify" : "Scan";
}

export function historyResult(run: RunSummary) {
  const type = historyType(run);
  if (type === "Fix" && run.repairResult?.number) return "PR opened";
  if (type === "Scan" && (run.newBugs || run.repeatBugs)) return "Bugs found";
  if (run.state !== "completed") return undefined;
  if (type === "Scan") return "No bugs found";
  if (type === "Verify" && !run.uncertainWrite) {
    if (run.regressionResult === "blocked") return "Inconclusive";
    if (run.regressionResult === "passed" || run.fixResult?.status === "fixed")
      return "Fix verified";
    if (
      run.regressionResult === "failed" ||
      run.fixResult?.status === "still_failing"
    )
      return "Bug still present";
  }
  return "Inconclusive";
}

export function matchesRunHistory(run: RunSummary, filters: RunHistoryFilters) {
  return (
    (!filters.runType || historyType(run) === filters.runType) &&
    (!filters.runState || run.state === filters.runState) &&
    (!filters.runResult || historyResult(run) === filters.runResult) &&
    (!filters.startedFrom ||
      Date.parse(run.createdAt) >= Date.parse(filters.startedFrom)) &&
    (!filters.startedBefore ||
      Date.parse(run.createdAt) < Date.parse(filters.startedBefore))
  );
}
