import { Cron } from "croner";
import type { Agent, AgentInput } from "./domain.ts";

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const defaultWindow = {
  days: [0, 1, 2, 3, 4, 5, 6],
  start: "00:00",
  end: "24:00",
  maxRunsPerMonth: 30,
};

type Schedule = Pick<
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

function cronParts(agent: Pick<Schedule, "cronExpression">) {
  const value = agent.cronExpression?.trim();
  if (!value) return;
  const match = value.match(/^(.*?)\s+x([1-9]\d{0,3})$/i);
  return {
    expression: match?.[1] ?? value,
    runs: match ? Number(match[2]) : undefined,
  };
}

export function scheduleEnabled(
  agent: Pick<Schedule, "intervalMinutes" | "cronExpression">,
) {
  return agent.intervalMinutes > 0 || Boolean(agent.cronExpression);
}

export function scheduledRunLimit(
  agent: Pick<Schedule, "cronExpression" | "maxScheduledRuns">,
) {
  return agent.maxScheduledRuns ?? cronParts(agent)?.runs;
}

export function validateSchedule(agent: Schedule) {
  ensure(
    agent.mode !== "vanilla" || !scheduleEnabled(agent),
    "Vanilla agent runs are manual. Turn off the schedule before using this mode.",
  );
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

export function nextScheduleTime(
  agent: Schedule,
  after: number,
): number | undefined {
  if (!scheduleEnabled(agent)) return;
  const start = agent.scheduleStartAt ? Date.parse(agent.scheduleStartAt) : 0;
  const from = Math.max(after, start - 1);
  const parts = cronParts(agent);
  const next = parts
    ? new Cron(parts.expression, { timezone: agent.scheduleTimeZone })
        .nextRun(new Date(from))
        ?.getTime()
    : Math.max(after + agent.intervalMinutes * 60000, start);
  if (!next || (agent.scheduleEndAt && next >= Date.parse(agent.scheduleEndAt)))
    return;
  return next;
}

function inWindow(agent: Pick<Schedule, "scheduleWindow">, at: number) {
  const window = agent.scheduleWindow ?? defaultWindow;
  const date = new Date(at);
  const time = date.toISOString().slice(11, 16);
  const day = date.getUTCDay();
  return window.start < window.end
    ? window.days.includes(day) && time >= window.start && time < window.end
    : (window.days.includes(day) && time >= window.start) ||
        (window.days.includes((day + 6) % 7) && time < window.end);
}

export function nextEligibleScheduleTime(
  agent: Schedule,
  after: number,
): number | undefined {
  let next = nextScheduleTime(agent, after);
  if (agent.cronExpression || !next) return next;
  for (let minute = 0; minute <= 7 * 24 * 60; minute++) {
    if (inWindow(agent, next)) return next;
    next += 60000;
    if (agent.scheduleEndAt && next >= Date.parse(agent.scheduleEndAt)) return;
  }
}

export function initialScheduleTime(
  agent: Schedule,
  now = Date.now(),
): number | undefined {
  if (!scheduleEnabled(agent)) return;
  if (agent.scheduleStartAt) {
    const start = Date.parse(agent.scheduleStartAt);
    if (start <= now)
      return agent.cronExpression
        ? nextScheduleTime(agent, now)
        : inWindow(agent, now)
          ? now
          : nextEligibleScheduleTime(
              agent,
              now - agent.intervalMinutes * 60000,
            );
    return agent.cronExpression
      ? nextScheduleTime(agent, start - 1)
      : nextEligibleScheduleTime(agent, start - agent.intervalMinutes * 60000);
  }
  return nextEligibleScheduleTime(agent, now);
}

export function scheduleStopReason(
  agent: Agent,
  now = Date.now(),
): string | undefined {
  if (!scheduleEnabled(agent)) return;
  if (agent.scheduleEndAt && now >= Date.parse(agent.scheduleEndAt))
    return "Schedule end reached.";
  if (
    scheduledRunLimit(agent) &&
    (agent.scheduledRunsTotal ?? 0) >= scheduledRunLimit(agent)!
  )
    return "Total scheduled run limit reached.";
  if (
    agent.maxScheduledMinutes &&
    (agent.scheduledReservedMinutes ??
      (agent.scheduledRunsTotal ?? 0) * (agent.maxMinutes + 10)) +
      agent.maxMinutes +
      10 >
      agent.maxScheduledMinutes
  )
    return "Schedule time budget reached.";
  if (
    agent.maxScheduledCostCents &&
    (agent.scheduledCostCapacityCents ??
      (agent.scheduledRunsTotal ?? 0) * (agent.maxCostCents ?? 0)) +
      (agent.maxCostCents ?? 0) >
      agent.maxScheduledCostCents
  )
    return "Schedule cost budget reached.";
}

// UTC windows include the start and exclude the end. Overnight windows belong
// to the selected start day. Admission starts runs; it does not stop active work.
export function scheduleDue(agent: Agent, now = Date.now()): boolean {
  if (
    !scheduleEnabled(agent) ||
    !agent.nextRunAt ||
    agent.nextRunAt > now ||
    scheduleStopReason(agent, now)
  )
    return false;
  if (agent.scheduleStartAt && now < Date.parse(agent.scheduleStartAt))
    return false;
  const window = agent.scheduleWindow ?? defaultWindow;
  const date = new Date(now);
  if (
    agent.scheduledMonth === date.toISOString().slice(0, 7) &&
    (agent.scheduledRuns ?? 0) >= window.maxRunsPerMonth
  )
    return false;
  if (agent.cronExpression) return true;
  if (
    agent.lastRunAt !== undefined &&
    now < agent.lastRunAt + agent.intervalMinutes * 60000
  )
    return false;
  return inWindow(agent, now);
}

export function previewSchedule(
  agent: Schedule &
    Partial<
      Pick<
        Agent,
        | "scheduledRunsTotal"
        | "scheduledRuns"
        | "scheduledMonth"
        | "scheduledReservedMinutes"
        | "scheduledCostCapacityCents"
      >
    >,
  from = Date.now(),
  count = 4,
) {
  validateSchedule(agent);
  const times: string[] = [];
  let next = initialScheduleTime(agent, from);
  let month = agent.scheduledMonth ?? "";
  let monthlyRuns = agent.scheduledRuns ?? 0;
  const total = Math.min(
    (scheduledRunLimit(agent) ?? 1000) - (agent.scheduledRunsTotal ?? 0),
    agent.maxScheduledMinutes
      ? Math.floor(
          (agent.maxScheduledMinutes - (agent.scheduledReservedMinutes ?? 0)) /
            (agent.maxMinutes + 10),
        )
      : 1000,
    agent.maxScheduledCostCents
      ? Math.floor(
          (agent.maxScheduledCostCents -
            (agent.scheduledCostCapacityCents ?? 0)) /
            (agent.maxCostCents ?? 1),
        )
      : 1000,
  );
  for (let i = 0; i < Math.min(count, total); i++) {
    if (!next) break;
    const date = new Date(next);
    const nextMonth = date.toISOString().slice(0, 7);
    if (nextMonth !== month) {
      month = nextMonth;
      monthlyRuns = 0;
    }
    if (monthlyRuns >= agent.scheduleWindow.maxRunsPerMonth) {
      next = nextEligibleScheduleTime(
        agent,
        Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) - 1,
      );
      i--;
      continue;
    }
    times.push(new Date(next).toISOString());
    monthlyRuns++;
    next = nextEligibleScheduleTime(agent, next);
  }
  return times;
}
