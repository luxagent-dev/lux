// Reasons a run ended that point at Lux or its model provider. Most of these
// runs end as "stopped", because no result was saved, so the state alone hides
// them. Left out: limits, a person's own stop, a rejected customer key, and
// checks the tested app kept from finishing.
export const RUN_PROBLEM_REASONS = [
  "Hosted agent setup failed",
  "API token setup failed",
  "Agent session failed",
  "Invalid agent report",
  "No progress for 30 minutes",
  "Browser startup exceeded three minutes",
  "Cost usage is unavailable",
  "Worker heartbeat expired. Cleanup is pending.",
];
// A run whose agent never started fails without a reason.
const listed = RUN_PROBLEM_REASONS.map((reason) => `'${reason}'`).join(",");
export const RUN_PROBLEM_SQL = `(data->>'stopReason' IN (${listed}) OR (data->>'state'='failed' AND data->>'stopReason' IS NULL))`;

// Two such runs within an hour are a pattern, not bad luck.
export const RUN_PROBLEM_ALERT = { runs: 2, seconds: 3600 };
// Problem runs of the last hour. The lux_runs_problem index holds exactly the
// runs that match RUN_PROBLEM_SQL, so change both together. Saved times are UTC
// text in one format, so they compare in time order.
export const recentRunProblemSql = (run: string) =>
  `${run}.kind='run' AND ${RUN_PROBLEM_SQL.replaceAll("data->", `${run}.data->`)}
    AND ${run}.data->>'completedAt' > to_char(now() AT TIME ZONE 'UTC' - interval '${RUN_PROBLEM_ALERT.seconds} seconds','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
