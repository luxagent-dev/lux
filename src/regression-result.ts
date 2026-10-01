import type { Run } from "./domain.ts";

export function regressionOutcome(
  run: Pick<Run, "state" | "fixResult" | "uncertainWrite">,
) {
  if (run.state === "completed" && !run.uncertainWrite && run.fixResult)
    return run.fixResult.status === "fixed" ? "passed" : "failed";
  return ["blocked", "failed", "stopped", "completed"].includes(run.state)
    ? "blocked"
    : "pending";
}
