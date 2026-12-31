// Shared by the operator API and the admin page, so both report one comparison.
export type CiRun = {
  id: number;
  url: string;
  sha: string;
  startedAt: string;
  seconds: number;
  jobSeconds: number;
  // Null when nobody counted them. A release counts its own lines.
  lines: number | null;
  minutesPerMillionLines: number | null;
};

export function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

// Compares the median of the newest runs with that of the oldest ones. A third
// of the runs on each side, at most 20, keeps one slow run from deciding it.
export function summarizeCi(runs: CiRun[]) {
  const compare = (pick: (run: CiRun) => number | null) => {
    const values = runs
      .map(pick)
      .filter((value): value is number => value !== null);
    if (values.length < 2) return null;
    const compared = Math.max(1, Math.min(20, Math.floor(values.length / 3)));
    const first = median(values.slice(0, compared));
    const last = median(values.slice(-compared));
    return {
      compared,
      first,
      last,
      // Percent. Negative is less.
      change: Math.round((last / first - 1) * 100),
    };
  };
  return {
    minutesPerMillionLines: compare((run) => run.minutesPerMillionLines),
    seconds: compare((run) => run.seconds),
    jobSeconds: compare((run) => run.jobSeconds),
    lines: compare((run) => run.lines),
  };
}
