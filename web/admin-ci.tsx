"use client";

import { useEffect, useMemo, useState } from "react";
import { Table } from "@cloudflare/kumo/components/table";
import { median, summarizeCi, type CiRun } from "../src/ci-summary.ts";
import type { readCiRuns } from "../src/ci-runs.ts";
import {
  GUTTER,
  Hover,
  Legend,
  Row,
  TimeChart,
  Track,
  useHydrated,
  useWidth,
  type Axis,
} from "./admin-charts.tsx";
import { FilterTabs } from "./filter-tabs.tsx";
import { LocalDate } from "./ui.tsx";

type Ci = Awaited<ReturnType<typeof readCiRuns>>;
type Period = "30" | "90" | "all";
const PERIODS: readonly (readonly [Period, string])[] = [
  ["30", "30 runs"],
  ["90", "90 runs"],
  ["all", "All runs"],
];
// Each point of the line is the median of this run and the ones before it.
const SMOOTH = 10;
const LATEST = 10;

const whole = new Intl.NumberFormat("en-US");
const minutes = (value: number) => `${value.toFixed(1)} min`;
const day = (value: string) =>
  new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
  }).format(new Date(value));

function smooth(values: (number | null)[]) {
  return values.map((value, index) => {
    const recent = values
      .slice(Math.max(0, index - SMOOTH + 1), index + 1)
      .filter((item): item is number => item !== null);
    return value === null || !recent.length ? null : median(recent);
  });
}

// Runs in a row, at equal distances. A few of them carry their date.
function runAxis(runs: CiRun[], local: boolean): Axis {
  const step = Math.max(1, Math.ceil(runs.length / 5));
  return {
    start: 0,
    bucketMs: 1,
    buckets: runs.length,
    spanMs: runs.length,
    anchor: runs.length,
    live: false,
    reduced: true,
    local,
    filling: false,
    ticks: runs.flatMap((_, index) =>
      index % step === Math.floor(step / 2) ? [index + 0.5] : [],
    ),
    tickLabel: (time) => day(runs[Math.floor(time)]!.startedAt),
  };
}

function headline(change: number | undefined) {
  if (change === undefined) return "CI times";
  if (change === 0) return "CI takes the same time per line of code";
  return `CI takes ${Math.abs(change)}% ${change < 0 ? "less" : "more"} time per line of code`;
}

function Charts({ runs, axis }: { runs: CiRun[]; axis: Axis }) {
  const [hover, setHover] = useState<number | null>(null);
  const [frame, width] = useWidth<HTMLDivElement>();
  const value = useMemo(() => ({ index: hover, set: setHover }), [hover]);
  const tracks = useMemo(
    () =>
      [
        {
          title: "Minutes per million lines of code",
          height: 220,
          values: runs.map((run) => run.minutesPerMillionLines),
        },
        {
          title: "Minutes per run",
          height: 130,
          values: runs.map((run) => run.seconds / 60),
        },
        {
          title: "Minutes of all jobs together",
          height: 152,
          values: runs.map((run) => run.jobSeconds / 60),
        },
      ].map((track) => ({ ...track, typical: smooth(track.values) })),
    [runs],
  );
  const run = hover === null ? undefined : runs[hover];
  const left = GUTTER + ((hover ?? 0) + 0.5) * ((width - GUTTER) / runs.length);
  return (
    <Hover.Provider value={value}>
      <section
        className="overview-panel overview-timeline"
        aria-label="Runs"
        onPointerLeave={() => setHover(null)}
      >
        {tracks.map((track, index) => (
          <Track
            key={track.title}
            title={track.title}
            legend={
              index === 0 && (
                <Legend
                  items={[
                    { key: "ci", label: "Each run", value: "" },
                    {
                      key: "median",
                      label: `Median of ${SMOOTH} runs`,
                      value: "",
                    },
                  ]}
                />
              )
            }
          >
            <div ref={index === 0 ? frame : undefined}>
              <TimeChart
                axis={axis}
                height={track.height}
                ticks={index === tracks.length - 1}
                label={`${track.title} for ${runs.length} runs. The last ${SMOOTH} runs have a median of ${(track.typical.findLast((item) => item !== null) ?? 0).toFixed(1)}. Use the arrow keys to read each run.`}
                format={(item) => whole.format(item)}
                bars={[
                  {
                    key: "ci",
                    label: "Each run",
                    values: track.values.map((item) => item ?? 0),
                  },
                ]}
                lines={[
                  { key: "median", label: "Median", values: track.typical },
                ]}
              />
            </div>
          </Track>
        ))}
        {run && (
          <div
            className="overview-tooltip"
            role="status"
            data-side={left > width * 0.5 ? "left" : "right"}
            style={{ left }}
          >
            <p>
              <LocalDate value={run.startedAt} />
            </p>
            <Row
              k="ci"
              label="Per million lines"
              value={
                run.minutesPerMillionLines === null
                  ? "Not counted"
                  : minutes(run.minutesPerMillionLines)
              }
            />
            <Row k="ci" label="Run" value={minutes(run.seconds / 60)} />
            <Row k="ci" label="All jobs" value={minutes(run.jobSeconds / 60)} />
            {run.lines !== null && (
              <Row
                k="ci"
                label="Lines of code"
                value={whole.format(run.lines)}
              />
            )}
          </div>
        )}
      </section>
    </Hover.Provider>
  );
}

export default function AdminCi({ initial }: { initial: Ci | null }) {
  const [data, setData] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [period, setPeriod] = useState<Period>("90");
  const hydrated = useHydrated();
  // Once for each visit. The page does not poll.
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/operator/ci?limit=500", {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw Error(body.error || "Refresh failed.");
        setData(body);
      })
      .catch((failure) => {
        if (!controller.signal.aborted)
          setError(
            failure instanceof Error ? failure.message : "Refresh failed.",
          );
      });
    return () => controller.abort();
  }, []);

  const all = data?.runs;
  const runs = useMemo(
    () => (all ? (period === "all" ? all : all.slice(-Number(period))) : []),
    [all, period],
  );
  const summary = useMemo(() => summarizeCi(runs), [runs]);
  const axis = useMemo(() => runAxis(runs, hydrated), [runs, hydrated]);
  const rate = summary.minutesPerMillionLines;
  const problem = error || data?.error;
  const tiles = [
    ["Per million lines", rate, minutes],
    ["Per run", summary.seconds, (value: number) => minutes(value / 60)],
    ["All jobs", summary.jobSeconds, (value: number) => minutes(value / 60)],
    [
      "Lines of code",
      summary.lines,
      (value: number) => whole.format(Math.round(value)),
    ],
  ] as const;
  return (
    <main className="admin-main overview">
      <header className="overview-head">
        <div className="overview-status">
          <div>
            <h1>{headline(rate?.change)}</h1>
            <p>
              {rate
                ? `Median of the last ${rate.compared} runs, compared with the first ${rate.compared} of ${runs.length}.`
                : "There are not enough runs to compare."}
            </p>
          </div>
        </div>
        <div className="overview-controls">
          <FilterTabs
            label="Number of runs"
            variant="pills"
            value={period}
            options={PERIODS}
            onChange={setPeriod}
          />
          <span className="overview-quiet" role="status">
            {problem ? (
              problem
            ) : data?.checkedAt ? (
              <>
                Checked GitHub <LocalDate value={data.checkedAt} />
              </>
            ) : (
              "Checking GitHub for new runs…"
            )}
          </span>
        </div>
      </header>
      {runs.length > 0 && (
        <div className="overview-grid-layout">
          <dl className="overview-vitals" data-count={tiles.length}>
            {tiles.map(([label, value, format]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value ? format(value.last) : "–"}</dd>
                <dd>{value ? `Was ${format(value.first)}` : "No data"}</dd>
              </div>
            ))}
          </dl>
          <Charts key={period} runs={runs} axis={axis} />
          <section
            className="overview-panel overview-table"
            aria-label="Latest runs"
          >
            <header>
              <h2>Latest runs</h2>
            </header>
            <div>
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Version</Table.Head>
                    <Table.Head>Started</Table.Head>
                    <Table.Head>Run</Table.Head>
                    <Table.Head>All jobs</Table.Head>
                    <Table.Head>Per million lines</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {runs
                    .slice(-LATEST)
                    .reverse()
                    .map((run) => (
                      <Table.Row key={run.id}>
                        <Table.Cell>
                          <a
                            href={run.url}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            <code>{run.sha.slice(0, 8)}</code>
                          </a>
                        </Table.Cell>
                        <Table.Cell>
                          <LocalDate value={run.startedAt} />
                        </Table.Cell>
                        <Table.Cell>{minutes(run.seconds / 60)}</Table.Cell>
                        <Table.Cell>{minutes(run.jobSeconds / 60)}</Table.Cell>
                        <Table.Cell>
                          {run.minutesPerMillionLines === null
                            ? "Not counted"
                            : minutes(run.minutesPerMillionLines)}
                        </Table.Cell>
                      </Table.Row>
                    ))}
                </Table.Body>
              </Table>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}
