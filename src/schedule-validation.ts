import { Cron } from "croner";
import type { AgentInput } from "./domain.ts";
import { cronParts } from "./schedule-limits.ts";

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
export type Schedule = Pick<
  AgentInput,
  | "intervalMinutes"
  | "cronExpression"
  | "scheduleTimeZone"
  | "scheduleStartAt"
  | "scheduleEndAt"
  | "maxScheduledRuns"
  | "maxScheduledMinutes"
  | "maxScheduledCostCents"
  | "maxMinutes"
  | "maxCostCents"
  | "scheduleWindow"
> & { mode?: AgentInput["mode"] };

export function validateSchedule(agent: Schedule) {
  const parts = cronParts(agent);
  ensure(
    !parts || !agent.intervalMinutes,
    "Choose an interval or cron expression.",
  );
  ensure(
    !parts?.runs ||
      !agent.maxScheduledRuns ||
      parts.runs === agent.maxScheduledRuns,
    "The cron run count and total run limit must match.",
  );
  if (agent.scheduleStartAt && agent.scheduleEndAt)
    ensure(
      Date.parse(agent.scheduleStartAt) < Date.parse(agent.scheduleEndAt),
      "The schedule end must be after its start.",
    );
  ensure(
    !agent.maxScheduledMinutes ||
      agent.maxScheduledMinutes >= agent.maxMinutes + 10,
    "The schedule time budget must cover one run and cleanup.",
  );
  ensure(
    !agent.maxScheduledCostCents || Boolean(agent.maxCostCents),
    "Set a per-run cost limit before a schedule cost budget.",
  );
  ensure(
    !agent.maxScheduledCostCents ||
      agent.maxScheduledCostCents >= (agent.maxCostCents ?? 0),
    "The schedule cost budget must cover one run.",
  );
  if (parts)
    ensure(
      parts.expression.split(/\s+/).length === 5,
      "Use a five-field cron expression: minute hour day month weekday.",
    );
  try {
    new Intl.DateTimeFormat("en", { timeZone: agent.scheduleTimeZone });
    if (parts) {
      const job = new Cron(parts.expression, {
        timezone: agent.scheduleTimeZone,
      });
      ensure(job.nextRun() !== null, "The cron expression has no future time.");
    }
  } catch {
    ensure(false, "Use a valid five-field cron expression and time zone.");
  }
}
