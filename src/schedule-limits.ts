export const scheduleKeyRequired = "Scheduled tests need your own AI key.";
export const scheduleKeyRefused = "Your AI key was refused.";
export const scheduleStartFailed = "Lux couldn’t start this test.";

export function cronParts(agent: { cronExpression?: string }) {
  const value = agent.cronExpression?.trim();
  if (!value) return;
  const match = value.match(/^(.*?)\s+x([1-9]\d{0,3})$/i);
  return {
    expression: match?.[1] ?? value,
    runs: match ? Number(match[2]) : undefined,
  };
}

export function scheduledRunLimit(agent: {
  cronExpression?: string;
  maxScheduledRuns?: number;
}) {
  return agent.maxScheduledRuns ?? cronParts(agent)?.runs;
}

export function scheduleEnabled(agent: {
  intervalMinutes: number;
  cronExpression?: string;
  archivedAt?: string;
}) {
  return (
    !agent.archivedAt &&
    (agent.intervalMinutes > 0 || Boolean(agent.cronExpression))
  );
}
