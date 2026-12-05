// The simple schedule controls map onto the existing cron contract: a
// five-field expression in an IANA time zone. Anything those controls cannot
// show exactly reads as "custom", so a save never rewrites it silently.

export type SimpleFrequency = "hourly" | "daily" | "weekly";
export type SimpleSchedule = {
  frequency: SimpleFrequency;
  /** Days of the week, 0 = Sunday, sorted. */
  days: readonly number[];
  /** HH:MM in the schedule's time zone. Hourly schedules ignore it. */
  time: string;
};
export type ScheduleChoice =
  | { frequency: "off" }
  | { frequency: "custom" }
  | SimpleSchedule;

export const EVERY_DAY: readonly number[] = [0, 1, 2, 3, 4, 5, 6];
export const DEFAULT_TIME = "09:00";
const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const number = (text: string, max: number) =>
  /^\d{1,2}$/.test(text) && Number(text) <= max ? Number(text) : undefined;

function parseDays(field: string): readonly number[] | undefined {
  if (field === "*") return EVERY_DAY;
  const days = new Set<number>();
  for (const part of field.split(",")) {
    const [from = "", to = from] = part.split("-");
    const start = number(from, 7);
    const end = number(to, 7);
    if (start === undefined || end === undefined || start > end) return;
    for (let day = start; day <= end; day++) days.add(day % 7);
  }
  return [...days].toSorted((a, b) => a - b);
}

/** Reads a simple schedule from a cron expression, if it is one. */
export function parseCron(expression: string): SimpleSchedule | undefined {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (dayOfMonth !== "*" || month !== "*") return;
  if (minute === "0" && hour === "*" && dayOfWeek === "*")
    return { frequency: "hourly", days: EVERY_DAY, time: DEFAULT_TIME };
  const m = number(minute, 59);
  const h = number(hour, 23);
  const days = parseDays(dayOfWeek);
  if (m === undefined || h === undefined || !days?.length) return;
  const time = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  return days.length === 7
    ? { frequency: "daily", days: EVERY_DAY, time }
    : { frequency: "weekly", days, time };
}

/** The most runs a schedule can start in a 31-day month. */
export function monthlyRunLimit(schedule: SimpleSchedule) {
  if (schedule.frequency === "hourly") return 24 * 31;
  if (schedule.frequency === "daily") return 31;
  const days = schedule.days.length;
  return 4 * days + Math.min(days, 3);
}

export function cronFor(schedule: SimpleSchedule) {
  if (schedule.frequency === "hourly") return "0 * * * *";
  const [hour, minute] = schedule.time.split(":").map(Number);
  const days =
    schedule.frequency === "daily" || schedule.days.length === 7
      ? "*"
      : schedule.days.join(",");
  return `${minute} ${hour} * * ${days}`;
}

export function readSchedule(draft: {
  scheduled: boolean;
  scheduleType: "interval" | "cron";
  cronExpression: string;
  scheduleStartAt: string;
  maxRunsPerMonth: number;
}): ScheduleChoice {
  if (!draft.scheduled) return { frequency: "off" };
  const simple =
    draft.scheduleType === "cron" && !draft.scheduleStartAt
      ? parseCron(draft.cronExpression)
      : undefined;
  // A lower monthly cap changes when the schedule stops, so keep it visible.
  return simple && draft.maxRunsPerMonth >= monthlyRunLimit(simple)
    ? simple
    : { frequency: "custom" };
}

function listDays(days: readonly number[]) {
  if (days.join() === "1,2,3,4,5") return "weekday";
  // Week order starts on Monday.
  const names = days
    .toSorted((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
    .map((day) => DAY_NAMES[day]!);
  return names.length < 3
    ? names.join(" and ")
    : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
}

export function formatTime(time: string) {
  const [hour, minute] = time.split(":").map(Number);
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  }).format(Date.UTC(2000, 0, 1, hour, minute));
}

export function describeSchedule(schedule: SimpleSchedule) {
  if (schedule.frequency === "hourly") return "Every hour";
  const days = schedule.frequency === "daily" ? "day" : listDays(schedule.days);
  return `Every ${days} at ${formatTime(schedule.time)}`;
}

/** "Every weekday at 9:00 AM", or undefined for other cron expressions. */
export function describeCron(expression: string) {
  const schedule = parseCron(expression);
  return schedule && describeSchedule(schedule);
}

export function timeZoneName(timeZone: string) {
  return timeZone.replaceAll("_", " ");
}

/** "New York time" for America/New_York; "UTC" for UTC. */
export function zoneLabel(timeZone: string) {
  if (timeZone === "UTC" || timeZone === "Etc/UTC") return "UTC";
  return `${timeZoneName(timeZone.split("/").at(-1)!)} time`;
}

export function browserTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function timeZones(current: string) {
  const zones = Intl.supportedValuesOf("timeZone");
  return [...new Set(["UTC", current, ...zones])];
}
