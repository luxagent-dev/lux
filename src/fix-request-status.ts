import type { FixRequest, Run } from "./domain.ts";
import { terminalRun } from "./run-transitions.ts";

// Derives a fix request's status from the newest fix check run that started
// after the request. See fix-request.ts for the transitions.
export type FixRequestStatus =
  | { state: "waiting_for_deploy" }
  | { state: "checking"; runId: string }
  | {
      state: "passed" | "still_broken" | "check_failed";
      runId: string;
      checkedAt: string;
    };

const checkFindingId = (run: Run) =>
  run.nativeCheck?.findingId || run.fixCheck?.findingId;

export function fixRequestStatus(
  request: FixRequest,
  runs: Run[],
  findingId: string,
): FixRequestStatus {
  const latest = runs
    .filter(
      (run) =>
        checkFindingId(run) === findingId &&
        run.createdAt >= request.requestedAt,
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (!latest) return { state: "waiting_for_deploy" };
  if (!terminalRun(latest.state))
    return { state: "checking", runId: latest.id };
  const checkedAt =
    latest.fixResult?.observedAt || latest.updatedAt || latest.createdAt;
  const verdict =
    latest.state === "completed" && !latest.uncertainWrite
      ? latest.fixResult?.status
      : undefined;
  return {
    state:
      verdict === "fixed"
        ? "passed"
        : verdict === "still_failing"
          ? "still_broken"
          : "check_failed",
    runId: latest.id,
    checkedAt,
  };
}

// The status people see: a settled request keeps its recorded outcome.
export function findingFixRequestStatus(
  request: FixRequest,
  runs: Run[],
  findingId: string,
): FixRequestStatus {
  if (request.outcome && request.runId && request.settledAt)
    return {
      state: request.outcome,
      runId: request.runId,
      checkedAt: request.settledAt,
    };
  return fixRequestStatus(request, runs, findingId);
}
