import { scheduleWindowSchema } from "./domain.ts";
import type { Agent } from "./domain.ts";

// UTC windows include the start and exclude the end. Overnight windows belong
// to the selected start day. Admission starts runs; it does not stop active work.
export function scheduleDue(agent: Agent, now = Date.now()): boolean {
  if (!agent.intervalMinutes || !agent.nextRunAt || agent.nextRunAt > now)
    return false;
  if (
    agent.lastRunAt !== undefined &&
    now < agent.lastRunAt + agent.intervalMinutes * 60000
  )
    return false;
  const window = scheduleWindowSchema.parse(agent.scheduleWindow ?? {});
  const date = new Date(now);
  if (
    agent.scheduledMonth === date.toISOString().slice(0, 7) &&
    (agent.scheduledRuns ?? 0) >= window.maxRunsPerMonth
  )
    return false;
  const time = date.toISOString().slice(11, 16);
  const day = date.getUTCDay();
  return window.start < window.end
    ? window.days.includes(day) && time >= window.start && time < window.end
    : (window.days.includes(day) && time >= window.start) ||
        (window.days.includes((day + 6) % 7) && time < window.end);
}
