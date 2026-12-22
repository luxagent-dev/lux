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
