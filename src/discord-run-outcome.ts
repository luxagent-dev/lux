import type { Finding, Run } from "./domain.ts";
import { reportableFinding } from "./bug-suggestions.ts";
import { publicReason } from "./public-reason.ts";
export function discordRunOutcome(run: Run, findings?: Finding[]) {
  if (run.state === "completed" && !findings) return "Run finished";
  const saved = findings || [];
  const count = saved.filter(reportableFinding).length;
  const pending = saved.filter((f) =>
    ["candidate", "unresolved"].includes(f.status),
  ).length;
  if (run.state === "completed" && pending)
    return `${pending} ${pending === 1 ? "finding needs" : "findings need"} review`;
  if (run.state === "completed")
    return count
      ? `${count} ${count === 1 ? "bug" : "bugs"} found`
      : "No bugs found in this run";
  if (["failed", "blocked"].includes(run.state) && count)
    return `${count} ${count === 1 ? "bug" : "bugs"} found before the run stopped`;
  if (["failed", "blocked"].includes(run.state))
    // A hosted run counts no actions, but it has a session once it started.
    return run.actions || run.sessionId || run.explorerSessionId
      ? "The run couldn’t finish"
      : "The run couldn’t start";
  return run.state.charAt(0).toUpperCase() + run.state.slice(1);
}

// Keep the provider's raw reason in the run report; translate only this known
// stop at the presentation boundary without guessing which budget was reached.
export function discordRunFailure(
  run: Pick<Run, "blockers" | "error" | "stopReason">,
) {
  const reason = publicReason(run) || "The run ended before it could finish.";
  return reason ===
    "Anthropic server_error: Anthropic stopped: budget_reached" ||
    reason === "Anthropic stopped: budget_reached"
    ? "Anthropic stopped at its budget limit."
    : reason;
}
