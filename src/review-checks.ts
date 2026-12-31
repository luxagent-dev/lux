import type { z } from "zod";
import type { gh } from "./github-deployments.ts";

// Describe a failed merge gate without using display names or assuming that
// missing checks are still running. GitHub reports "pending" for zero statuses.
export function checkBlocker(
  checks: z.infer<typeof gh.checkRuns>,
  status: z.infer<typeof gh.status>,
): { mergeIssue?: "checks_failed" | "checks_running"; mergeBlocker: string } {
  const runs = checks.check_runs;
  const combined = status.total_count > 0 ? status.state : undefined;
  if (
    combined === "failure" ||
    combined === "error" ||
    runs.some(
      (run) =>
        run.status === "completed" &&
        (run.conclusion === "failure" || run.conclusion === "timed_out"),
    )
  )
    return {
      mergeIssue: "checks_failed",
      mergeBlocker: "One or more checks failed.",
    };
  if (
    combined === "pending" ||
    runs.some((run) =>
      ["queued", "requested", "pending", "waiting", "in_progress"].includes(
        run.status,
      ),
    )
  )
    return {
      mergeIssue: "checks_running",
      mergeBlocker: "Checks are still running.",
    };
  if (
    checks.total_count !== runs.length ||
    checks.total_count > 100 ||
    status.total_count > 100
  )
    return { mergeBlocker: "GitHub returned only some of the checks." };
  if (!runs.length && !combined)
    return {
      mergeBlocker: "GitHub hasn’t reported any checks for this commit.",
    };
  if (runs.some((run) => run.conclusion === "cancelled"))
    return { mergeBlocker: "A check was canceled." };
  if (runs.some((run) => run.conclusion === "action_required"))
    return { mergeBlocker: "A check needs your attention on GitHub." };
  if (
    !combined &&
    runs.every(
      (run) =>
        run.status === "completed" &&
        (run.conclusion === "neutral" || run.conclusion === "skipped"),
    )
  )
    return { mergeBlocker: "No check reported a pass." };
  return { mergeBlocker: "GitHub hasn’t confirmed the check results." };
}
