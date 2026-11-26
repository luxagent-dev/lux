import type { Agent } from "./domain.ts";
import { cronParts } from "./schedule-limits.ts";
export type DiscordScheduleReview = {
  agent: Agent;
  target: string;
  reviewId: string;
  base: string;
  revision: string;
  nextRuns: number[];
  wasEnabled: boolean;
};
export function scheduleFrequency(agent: Agent) {
  const cron = cronParts(agent)?.expression;
  if (!cron) return `Every ${agent.intervalMinutes} min`;
  const [minute, hour, day, month, weekday] = cron.split(/\s+/);
  if (
    /^\d+$/.test(minute!) &&
    /^\d+$/.test(hour!) &&
    day === "*" &&
    month === "*" &&
    ["*", "1-5"].includes(weekday!)
  )
    return `${weekday === "1-5" ? "Weekdays" : "Every day"} at ${hour!.padStart(2, "0")}:${minute!.padStart(2, "0")}`;
  return `Cron: ${cron}`;
}

export const scheduleReviewZone = (agent: Agent) =>
  agent.cronExpression ? agent.scheduleTimeZone : "UTC";
