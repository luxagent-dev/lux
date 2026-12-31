import type { RunSummary } from "./model.ts";
import type { RunHistoryFilters } from "../src/run-history.ts";

export function runBounds(filters: RunHistoryFilters) {
  const midnight = (day: string, offset: number) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith("0000")) return;
    const date = new Date(day + "T00:00:00");
    const [, month, dayOfMonth] = day.split("-");
    if (
      date.getMonth() + 1 !== Number(month) ||
      date.getDate() !== Number(dayOfMonth)
    )
      return;
    date.setDate(date.getDate() + offset);
    // The history API accepts four-digit UTC years.
    if (date.getUTCFullYear() <= 9999) return date.toISOString();
  };
  return {
    ...filters,
    startedFrom: filters.startedFrom
      ? midnight(filters.startedFrom, 0)
      : undefined,
    startedBefore: filters.startedBefore
      ? midnight(filters.startedBefore, 1)
      : undefined,
  };
}

export function elapsedRun(
  run: Pick<RunSummary, "completedAt" | "createdAt" | "state">,
  now: number,
) {
  const end = run.completedAt
    ? Date.parse(run.completedAt)
    : ["completed", "failed", "stopped"].includes(run.state)
      ? NaN
      : now;
  const ms = end - Date.parse(run.createdAt);
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms > 0 && ms < 1000) return "<1s";
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const pair = (n: number) => String(n % 60).padStart(2, "0");
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}h ${pair(minutes)}m ${pair(seconds)}s`
    : minutes
      ? `${minutes}m ${pair(seconds)}s`
      : `${seconds}s`;
}
