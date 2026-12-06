import * as z from "zod";

const calendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(value + "T12:00:00Z");
    return (
      value.slice(0, 4) !== "0000" &&
      Number.isFinite(date.getTime()) &&
      date.toISOString().slice(0, 10) === value
    );
  }, "Choose a valid calendar date.");
export const findingDateFields = {
  createdPeriod: z
    .enum(["all", "today", "last7", "last30", "custom"])
    .default("all"),
  createdFrom: calendarDate.optional(),
  createdTo: calendarDate.optional(),
  timeZone: z
    .string()
    .max(100)
    .default("UTC")
    .refine((value) => {
      if (/^[+-]/.test(value)) return false;
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }, "Choose a valid time zone."),
};
export type FindingDates = {
  createdPeriod: "all" | "today" | "last7" | "last30" | "custom";
  createdFrom?: string;
  createdTo?: string;
  timeZone: string;
};
export const datePeriodLabels = {
  all: "All time",
  today: "Today",
  last7: "Last 7 days",
  last30: "Last 30 days",
  custom: "Custom range",
};
export function validFindingDates(input: FindingDates) {
  return input.createdPeriod === "custom"
    ? Boolean(input.createdFrom || input.createdTo) &&
        (!input.createdFrom ||
          !input.createdTo ||
          input.createdFrom <= input.createdTo)
    : !input.createdFrom && !input.createdTo;
}
// Dates remain calendar dates until PostgreSQL converts each midnight in the
// selected time zone. A DST day can have 23 or 25 hours.
export function findingDateBounds(input: FindingDates, now = new Date()) {
  if (input.createdPeriod === "all") return { from: null, to: null };
  if (input.createdPeriod === "custom")
    return { from: input.createdFrom || null, to: input.createdTo || null };
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: input.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (kind: string) =>
    parts.find((item) => item.type === kind)!.value;
  const to = `${part("year")}-${part("month")}-${part("day")}`;
  const start = new Date(to + "T12:00:00Z");
  start.setUTCDate(
    start.getUTCDate() -
      (input.createdPeriod === "last7"
        ? 6
        : input.createdPeriod === "last30"
          ? 29
          : 0),
  );
  return { from: start.toISOString().slice(0, 10), to };
}

export const findingDateInputSchema = z
  .object(findingDateFields)
  .refine(validFindingDates, "Choose a valid created date range.");
