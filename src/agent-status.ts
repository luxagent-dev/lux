// How the Agents list summarizes each agent. The TypeScript rules serve local
// workspaces and the browser; agentListGroupSql applies the same rules in
// Postgres so hosted pages can be ordered and counted by group. Change both.

// Reasons a schedule ends as configured, rather than because of an error.
// Also used as a Postgres regular expression.
export const plannedScheduleStopPattern =
  "^(Total scheduled run limit|Schedule end|Schedule time budget|Schedule cost budget|Stopped after a bug was found|Stopped after a confirmed bug|Stopped after an issue report)";
export const plannedScheduleStop = (reason: string) =>
  new RegExp(plannedScheduleStopPattern).test(reason);

export const runOutcomes = [
  "findings",
  "failed",
  "active",
  "passed",
  "stopped",
] as const;
export type RunOutcome = (typeof runOutcomes)[number];
export type RunOutcomeFacts = {
  state: string;
  // New bugs the run found: see newBugFinding.
  newBugs?: number;
  // Known bugs the run hit again: see repeatBugFinding.
  repeatBugs?: number;
  regressionResult?: "passed" | "failed" | "blocked" | "pending";
};

// One run's result, in the terms the list shows.
export function runOutcome(run: RunOutcomeFacts): RunOutcome {
  if (run.regressionResult === "failed") return "findings";
  if (run.regressionResult === "passed") return "passed";
  if (run.regressionResult === "blocked") return "failed";
  const ended = ["completed", "stopped", "failed", "blocked"].includes(
    run.state,
  );
  if (ended && (run.newBugs ?? 0) + (run.repeatBugs ?? 0) > 0)
    return "findings";
  if (run.state === "failed" || run.state === "blocked") return "failed";
  if (run.state === "completed") return "passed";
  if (run.state === "stopped") return "stopped";
  return "active";
}

// Ordered by what needs the user first. Every agent belongs to exactly one.
export const agentListGroups = [
  "findings",
  "unfinished",
  "active",
  "passing",
  "none",
] as const;
export type AgentListGroup = (typeof agentListGroups)[number];

export function agentListGroup(
  agent: { queuedStart?: unknown; scheduleDisabledReason?: string },
  latestRun?: RunOutcomeFacts,
): AgentListGroup {
  const outcome = latestRun && runOutcome(latestRun);
  if (outcome === "findings") return "findings";
  if (outcome === "failed") return "unfinished";
  if (agent.queuedStart || outcome === "active") return "active";
  if (
    agent.scheduleDisabledReason &&
    !plannedScheduleStop(agent.scheduleDisabledReason)
  )
    return "unfinished";
  if (outcome === "passed") return "passing";
  return "none";
}

// Drafting a fix doesn't test the site, so it never sets an agent's status
// or its run marks. statusRunSql applies the same rule to a run row.
export const statusRun = (run: {
  repair?: unknown;
  repairFindingId?: string;
}) => !run.repair && !run.repairFindingId;
export const statusRunSql = (run: string) => `NOT (${run}.data ? 'repair')`;

// runOutcome for a lux_records run row aliased `run`. `findings` is a boolean
// SQL expression: the run found a new bug or hit a known one again.
export const runOutcomeSql = (run: string, findings: string) => `CASE
  WHEN ${run}.data IS NULL THEN NULL
  WHEN COALESCE(${run}.data#>'{snapshot,agent,nativeRegression}',${run}.data#>'{snapshot,agent,regression}') IS NOT NULL
    AND (${run}.data->>'state' IN ('blocked','failed','stopped','completed')) THEN
    CASE WHEN ${run}.data->>'state'='completed' AND ${run}.data->'fixResult' IS NOT NULL
      AND COALESCE(${run}.data->>'uncertainWrite','false') IN ('false','null')
      THEN CASE WHEN ${run}.data#>>'{fixResult,status}'='fixed' THEN 'passed' ELSE 'findings' END
    ELSE 'failed' END
  WHEN ${run}.data->>'state' IN ('completed','stopped','failed','blocked') AND ${findings} THEN 'findings'
  WHEN ${run}.data->>'state' IN ('failed','blocked') THEN 'failed'
  WHEN ${run}.data->>'state'='completed' THEN 'passed'
  WHEN ${run}.data->>'state'='stopped' THEN 'stopped'
  ELSE 'active' END`;

// agentListGroup for an agent row aliased `agent` and an outcome expression.
export const agentListGroupSql = (agent: string, outcome: string) => `CASE
  WHEN ${outcome}='findings' THEN 'findings'
  WHEN ${outcome}='failed' THEN 'unfinished'
  WHEN jsonb_typeof(${agent}.data->'queuedStart')='object' OR ${outcome}='active' THEN 'active'
  WHEN COALESCE(${agent}.data->>'scheduleDisabledReason','')<>''
    AND ${agent}.data->>'scheduleDisabledReason' !~ '${plannedScheduleStopPattern}' THEN 'unfinished'
  WHEN ${outcome}='passed' THEN 'passing'
  ELSE 'none' END`;
