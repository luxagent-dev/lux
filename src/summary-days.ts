// Counts per calendar day for the workspace summary. It has no other
// dependencies, so the homepage demo's static copy can run it too.

export const SUMMARY_DAYS = 30;

// A bug's instants: when it was found, and when it was fixed or closed.
export type SummaryBug = {
  created: string;
  ended?: string;
  fixed: boolean;
  high: boolean;
};

export type SummaryDays = {
  timeZone: string;
  // Bugs still open now, and how many of them are high or critical.
  openBugs: number;
  openHigh: number;
  // One entry per calendar day in timeZone, oldest first, ending today.
  days: {
    date: string;
    // Bugs first found, and bugs a fix check passed for, on this day.
    found: number;
    fixed: number;
    // Bugs open when the day ended.
    open: number;
    // Test runs started on this day.
    runs: number;
  }[];
};

export function summaryDays(
  bugs: SummaryBug[],
  runStarts: string[],
  timeZone = "UTC",
  now = new Date(),
): SummaryDays {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const dayOf = (value: string | Date) => format.format(new Date(value));
  const today = Date.parse(`${dayOf(now)}T00:00:00Z`);
  const days = bugs.map((bug) => ({
    ...bug,
    created: dayOf(bug.created),
    ended: bug.ended ? dayOf(bug.ended) : undefined,
  }));
  const started = runStarts.map(dayOf);
  const result = Array.from({ length: SUMMARY_DAYS }, (_, index) => {
    const date = new Date(today - (SUMMARY_DAYS - 1 - index) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    return {
      date,
      found: days.filter((bug) => bug.created === date).length,
      fixed: days.filter((bug) => bug.fixed && bug.ended === date).length,
      open: days.filter(
        (bug) => bug.created <= date && (!bug.ended || bug.ended > date),
      ).length,
      runs: started.filter((day) => day === date).length,
    };
  });
  return {
    timeZone,
    openBugs: result.at(-1)!.open,
    openHigh: days.filter((bug) => !bug.ended && bug.high).length,
    days: result,
  };
}
