import type { Finding, Run } from "./domain.ts";
import { reportableFinding } from "./bug-suggestions.ts";
export function discordRunOutcome(run: Run, findings?: Finding[]) {
  if (run.state === "completed" && !findings) return "Testing finished";
  const saved = findings || [];
  const count = saved.filter(reportableFinding).length;
  const pending = saved.filter((f) =>
    ["candidate", "unresolved"].includes(f.status),
  ).length;
  if (run.state === "completed" && pending)
    return `${pending} ${pending === 1 ? "finding needs" : "findings need"} review`;
  if (run.state === "completed")
    return count
      ? `${count} ${count === 1 ? "issue" : "issues"} found`
      : "No issues found in this run";
  if (["failed", "blocked"].includes(run.state))
    return run.actions ? "Testing couldn’t finish" : "Couldn’t test";
  return run.state.charAt(0).toUpperCase() + run.state.slice(1);
}
