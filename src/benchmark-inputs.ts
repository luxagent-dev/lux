import * as z from "zod";

// Shared by the server, the Benchmarks page and the run page. No server imports.
export const benchmarkResults = [
  "confirmed",
  "false_positive",
  "unchecked",
] as const;
export type BenchmarkResult = (typeof benchmarkResults)[number];

/** Reads "org/project#12" or a GitHub pull request address. */
export function pullReference(text: string) {
  const match =
    /^(?:https:\/\/(?:www\.)?github\.com\/)?([a-z\d](?:[a-z\d-]{0,38}))\/([\w.-]{1,100})(?:\/pull\/|#)([1-9]\d{0,8})(?:[/?#].*)?$/i.exec(
      text.trim(),
    );
  if (!match || /^\.+$/.test(match[2]!)) return;
  return {
    repository: `${match[1]}/${match[2]}`.toLowerCase(),
    number: Number(match[3]),
  };
}

const pull = z
  .string()
  .max(300)
  .transform((text, context) => {
    const reference = pullReference(text);
    if (reference) return reference;
    context.addIssue({
      code: "custom",
      message: "Enter a link to a GitHub pull request.",
    });
    return z.NEVER;
  });

export const benchmarkMarkSchema = z
  .object({
    results: z
      .array(
        z
          .object({
            findingId: z.uuid(),
            result: z.enum(benchmarkResults),
            pull: pull.optional(),
          })
          .strict()
          .refine((item) => item.result !== "false_positive" || !item.pull, {
            message: "A false positive has no pull request.",
          }),
      )
      .max(100),
    // The findings the editor showed. A finding that joined the run after the
    // editor opened isn't here, and the save leaves it as it is.
    shown: z.array(z.uuid()).max(1000).optional(),
  })
  .strict();

export type BenchmarkPull = {
  url: string;
  repository: string;
  number: number;
  title: string;
  author: string;
  /** Null until Lux has read it from GitHub. */
  state: "open" | "closed" | "merged" | null;
  mergedAt: string | null;
  fixModel: string | null;
  fixEffort: string | null;
  openedAt: string | null;
};
export type Benchmarks = {
  runs: {
    id: string;
    repository: string;
    model: string | null;
    effort: string | null;
    language: string | null;
    startedAt: string | null;
    usdMicros: number | null;
    checkUsdMicros: number | null;
    /** Whether the person reading this can open the run. */
    canOpen: boolean;
  }[];
  results: {
    id: string;
    runId: string | null;
    /** Its finding in Lux, when the person reading this can open the run. */
    findingId?: string | null;
    /** The saved review stays separate from GitHub evidence. */
    result: BenchmarkResult;
    decision: BenchmarkDecision;
    /** Another result supplies the finding decision. Keep this PR in PR totals. */
    groupedUnder?: string;
    pull: BenchmarkPull | null;
  }[];
};

export const decisionLabels = {
  merge: "Confirmed by merge",
  human: "Reviewed manually",
  overridden: "Marked false positive",
  pending: "Pending",
  needs_review: "Needs review",
  unchecked: "Unchecked",
};
export type BenchmarkDecision = keyof typeof decisionLabels;

export function benchmarkDecision(
  result: BenchmarkResult,
  state: BenchmarkPull["state"],
  merged: boolean,
): BenchmarkDecision {
  if (result !== "unchecked") return "human";
  if (state === "merged" && merged) return "merge";
  if (!merged && state === "open") return "pending";
  if (!merged && state === "closed") return "needs_review";
  return "unchecked";
}

export function confirmedBug(row: Benchmarks["results"][number]) {
  return (
    row.decision !== "overridden" &&
    (row.result === "confirmed" || row.decision === "merge")
  );
}

/** Counts only confirmed bugs and marked runs. Each run's cost counts once. */
export function benchmarkTotals({ runs, results }: Benchmarks) {
  const findings = results.filter((r) => !r.groupedUnder);
  const checked = findings.filter((r) => r.result !== "unchecked");
  const confirmed = findings.filter(confirmedBug);
  const pulls = results.filter(confirmedBug).flatMap((r) => r.pull ?? []);
  const merged = pulls.filter((p) => p.state === "merged");
  const times = merged
    .flatMap((p) =>
      p.openedAt && p.mergedAt
        ? [Date.parse(p.mergedAt) - Date.parse(p.openedAt)]
        : [],
    )
    .filter((t) => t >= 0)
    .sort((a, b) => a - b);
  const middle = Math.floor(times.length / 2);
  const priced = runs.filter(
    (r) => r.usdMicros !== null && r.checkUsdMicros !== null,
  );
  const known = runs.filter(
    (r) =>
      r.usdMicros !== null ||
      (r.checkUsdMicros !== null && r.checkUsdMicros > 0),
  );
  const ids = new Set(priced.map((r) => r.id));
  const covered = confirmed.filter((r) => r.runId && ids.has(r.runId));
  const reviewed = checked.filter((r) => r.runId);
  return {
    runs: runs.length,
    findings: checked.length,
    reviewTotal: findings.filter((r) => r.runId || r.result !== "unchecked")
      .length,
    confirmed: confirmed.length,
    falsePositives: reviewed.filter((r) => r.result === "false_positive")
      .length,
    reviewed: reviewed.length,
    pulls: pulls.length,
    merged: merged.length,
    pending: pulls.filter((p) => p.state === "open").length,
    closed: pulls.filter((p) => p.state === "closed").length,
    repositories: new Set([...runs, ...pulls].map((r) => r.repository)).size,
    accepted: new Set(merged.map((p) => p.repository)).size,
    timed: times.length,
    median: times.length
      ? (times[middle]! + times[Math.floor((times.length - 1) / 2)]!) / 2
      : null,
    pricedRuns: priced.length,
    covered: covered.length,
    coveredMerged: covered.filter((r) => r.pull?.state === "merged").length,
    usdMicros: known.length
      ? known.reduce(
          (sum, r) => sum + (r.usdMicros ?? 0) + (r.checkUsdMicros ?? 0),
          0,
        )
      : null,
    matchedMicros: priced.length
      ? priced.reduce((sum, r) => sum + r.usdMicros! + r.checkUsdMicros!, 0)
      : null,
  };
}

export const benchmarkPeriods = {
  "": "Any time",
  "1": "Last 24 hours",
  "3": "Last 3 days",
  "7": "Last 7 days",
  "30": "Last 30 days",
} as const;
export type BenchmarkFilters = {
  search: string;
  author: string[];
  status: string[];
  repository: string[];
  since: keyof typeof benchmarkPeriods;
};

/** Every word has to match. A pasted address matches its own pull request. */
export function matchesBenchmark(
  pull: BenchmarkPull,
  filters: BenchmarkFilters,
  now: number,
) {
  const search = filters.search.trim();
  const linked = /github\.com\//i.test(search) && pullReference(search);
  const text =
    `${pull.title} ${pull.repository} #${pull.number} ${pull.author} ${pull.url}`.toLowerCase();
  return (
    (linked
      ? linked.repository === pull.repository.toLowerCase() &&
        linked.number === pull.number
      : search
          .toLowerCase()
          .split(/\s+/)
          .every((word) => text.includes(word))) &&
    (!filters.author.length || filters.author.includes(pull.author)) &&
    (!filters.status.length || filters.status.includes(pull.state ?? "")) &&
    (!filters.repository.length ||
      filters.repository.includes(pull.repository)) &&
    (!filters.since ||
      (!!pull.openedAt &&
        Date.parse(pull.openedAt) >= now - Number(filters.since) * 86400000))
  );
}
