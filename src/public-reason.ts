import type { Run } from "./domain.ts";
import { plannedScheduleStop } from "./agent-status.ts";

// Pull request comments, chat channels, and webhooks reach people who have no
// Lux account. They get a saved reason only when it is listed here, or when the
// agent wrote it about the tested app. Lux itself shows every reason.
export const STOPPED_EARLY = "Testing stopped early. The reason is in Lux.";

const PUBLIC = new Set([
  // How a run ended.
  "Agent finished task",
  "Agent finished testing",
  "Agent ended without a final answer",
  "First reproduced finding",
  "Finding limit reached",
  "Saved assertion passed",
  "Saved assertion still fails",
  "Reported at the time limit",
  "Reported at the spending limit",
  "Testing blocked",
  "Investigation blocked",
  "Check inconclusive",
  "Invalid agent report",
  "Agent session failed",
  "Hosted agent setup failed",
  "API token setup failed",
  "Saved session expired",
  "Browser startup exceeded three minutes",
  "No progress for 30 minutes",
  // A person, a newer commit, or the agent's own limits stopped it.
  "Stopped by user",
  "User stopped the run",
  "Run stopped or limit reached",
  "A newer commit replaced this one",
  "Time limit reached",
  "Run limit reached",
  "Budget reached",
  "Projected cost limit reached",
  "Cost usage is unavailable",
  "Cost limit: usage or price is unavailable",
  "Worker shutdown or allocation limit",
  "Worker execution retired. Start a new hosted run.",
  "Worker execution retired. Cleanup is pending.",
  "Worker heartbeat expired. Cleanup is pending.",
  // Errors.
  "The agent ended without a final report.",
  "The agent could not complete the saved check.",
  "The saved session is no longer available. Start a new run.",
  "Registered target cleanup remains unverified.",
  "Cleanup needs attention. Inspect remaining resources before retrying Stop.",
  "An external write had an unknown result. Review its evidence before another run.",
  "Agent ended its turn without a verified completion record.",
  "Worker restarted. Review state before resuming; browser identities were lost.",
  "Anthropic stopped: budget_reached",
  "Anthropic server_error: Anthropic stopped: budget_reached",
]);
const PUBLIC_PATTERN =
  /^((OpenAI|Anthropic|Google) (could not start the hosted agent|could not prepare the selected API tokens|did not confirm that the agent started\. Start a new run)\.|Draft PR #\d+ created)$/;

// Why Lux could not read the repository that a person chose. Lux wrote these.
const REPOSITORY_PATTERN =
  /^(Lux can't read [\w.-]+\/[\w.-]+\. Check its name and that it is public\.|[\w.-]+\/[\w.-]+ has (no branch named .{1,255}\.|no commits\.|moved\. Use its new GitHub address\.))$/;

type Reasons = Partial<
  Pick<Run, "state" | "blockers" | "error" | "stopReason">
>;

// One saved text, or undefined when other people may not read it.
export function publicText(run: Reasons, value: string | undefined) {
  return value &&
    (PUBLIC.has(value) ||
      PUBLIC_PATTERN.test(value) ||
      REPOSITORY_PATTERN.test(value) ||
      (!!run.blockers?.length && value === run.blockers.join("\n")))
    ? value
    : undefined;
}

// Why a run stopped, for people outside Lux. Undefined when nothing is saved,
// or when the run completed and there is nothing to explain.
export function publicReason(run: Reasons) {
  return (
    publicText(run, run.error) ??
    publicText(run, run.stopReason) ??
    (run.state !== "completed" && (run.error || run.stopReason)
      ? STOPPED_EARLY
      : undefined)
  );
}

// For the reports that name the stop reason and the error separately.
export function publicReasons(run: Reasons) {
  const error = publicText(run, run.error);
  return {
    error,
    stopReason:
      publicText(run, run.stopReason) ??
      (error ? undefined : publicReason(run)),
  };
}

const NO_MORE_RUNS = "No further runs are planned.";
const publicScheduleReason = (reason = NO_MORE_RUNS) =>
  reason === NO_MORE_RUNS || plannedScheduleStop(reason)
    ? reason
    : STOPPED_EARLY;
export const scheduleSummary = (name: string, reason?: string) =>
  `Schedule completed: ${name}. ${publicScheduleReason(reason)}`;

// A waiting alert goes through the same list.
export function publicScheduleSummary(name: string, summary: string) {
  const start = `Schedule completed: ${name}. `;
  return scheduleSummary(
    name,
    summary.startsWith(start) ? summary.slice(start.length) : summary,
  );
}
