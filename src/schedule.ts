import { Cron } from "croner";
import {
  cronParts,
  scheduleEnabled,
  scheduledRunLimit,
} from "./schedule-limits.ts";
export { scheduleEnabled, scheduledRunLimit } from "./schedule-limits.ts";
import type { Agent } from "./domain.ts";
import { validateSchedule, type Schedule } from "./schedule-validation.ts";
export { validateSchedule };

export {
  scheduleCreditsShort,
  scheduleKeyRequired,
  scheduleKeyRefused,
  scheduleStartFailed,
} from "./schedule-limits.ts";

const defaultWindow = {
  days: [0, 1, 2, 3, 4, 5, 6],
  start: "00:00",
  end: "24:00",
  maxRunsPerMonth: 30,
};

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

// What an edit must leave alone for a due time to stay the same one. Limits and
// the end date only decide whether that time may still start.
function scheduleTiming(agent: Schedule) {
  const { days, start, end } = agent.scheduleWindow ?? defaultWindow;
  return JSON.stringify([
    agent.intervalMinutes,
    cronParts(agent)?.expression,
    agent.scheduleTimeZone,
    agent.scheduleStartAt,
    ...(agent.cronExpression
      ? []
      : [start, end, ...days.toSorted((a, b) => a - b)]),
  ]);
}

// The next time to save with an edit. A time that waits for its start keeps its
// place, and that start then uses the edited settings.
export function editedScheduleTime(
  current: Agent | undefined,
  input: Schedule,
  now = Date.now(),
): Partial<
  Pick<Agent, "nextRunAt" | "scheduleWaitingSince" | "scheduleBranchRetryAt">
> {
  if (
    current?.nextRunAt &&
    (current.nextRunAt <= now || current.scheduleWaitingSince !== undefined) &&
    scheduleEnabled(current) &&
    scheduleTiming(current) === scheduleTiming(input)
  )
    return {};
  return {
    nextRunAt: current?.archivedAt
      ? undefined
      : initialScheduleTime(input, now),
    scheduleWaitingSince: undefined,
    scheduleBranchRetryAt: undefined,
  };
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
    agent.lastScheduledRunAt !== undefined &&
    now < agent.lastScheduledRunAt + agent.intervalMinutes * 60000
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
