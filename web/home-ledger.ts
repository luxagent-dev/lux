import type { SummaryDays } from "../src/summary-days.ts";
import type { UsageLedger } from "../src/domain.ts";
import { centsText } from "../src/pricing.ts";

// What the home page's 30-day charts draw. It has no other dependencies, so
// the homepage demo's static copy can redraw them for the visitor's clock.

export const shortDay = (day: string) =>
  new Date(`${day}T12:00:00`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });

export function ledgerChart(days: SummaryDays["days"]) {
  const total = (key: "found" | "fixed" | "runs") =>
    days.reduce((sum, day) => sum + day[key], 0);
  const peak = Math.max(1, ...days.flatMap((day) => [day.found, day.fixed]));
  const runPeak = Math.max(1, ...days.map((day) => day.runs));
  const openPeak = Math.max(1, ...days.map((day) => day.open));
  const height = (value: number, max: number) => `${(value / max) * 100}%`;
  return {
    found: total("found"),
    fixed: total("fixed"),
    runs: total("runs"),
    // A step line: the count holds for the whole day, then changes.
    line: days
      .map((day, index) => {
        const y = 1 - day.open / openPeak;
        return `${index ? "L" : "M"}${index} ${y} L${index + 1} ${y}`;
      })
      .join(" "),
    bars: days.map((day) => ({
      day,
      found: height(day.found, peak),
      fixed: height(day.fixed, peak),
      runs: height(day.runs, runPeak),
    })),
    firstDay: days[0] ? shortDay(days[0].date) : "",
  };
}

// The month's spend beside the charts.
export function monthSpend(usage: UsageLedger) {
  const spent = usage.usedCents + usage.reservedCents;
  return {
    spent,
    limit: usage.monthlyCents,
    value: `${centsText(spent)} / ${centsText(usage.monthlyCents)}`,
  };
}
