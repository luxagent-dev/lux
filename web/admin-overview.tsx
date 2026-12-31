"use client";

import { Readout } from "./uiarc/animated-counter/animated-counter";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from "react";
import {
  Hover,
  Legend,
  Row,
  TICK_HEIGHT,
  TimeChart,
  Track,
  Unavailable,
  useHydrated,
  useReducedMotion,
  useWidth,
  type Axis,
} from "./admin-charts.tsx";
import { FilterTabs } from "./filter-tabs.tsx";
import { OpenIcon, PauseIcon, PlayIcon } from "./icons.tsx";
import {
  OVERVIEW_WINDOWS,
  type OverviewWindow,
} from "../src/operational-log-inputs.ts";
import type { readOperatorOverview } from "../src/operator-overview.ts";

export type Overview = Awaited<ReturnType<typeof readOperatorOverview>>;
type Ready<K extends "traffic" | "synthetics" | "work" | "problems"> = Extract<
  Overview[K],
  { data: unknown }
>["data"];

const WINDOW_LABELS: readonly (readonly [OverviewWindow, string])[] = [
  ["15m", "15m"],
  ["1h", "1h"],
  ["6h", "6h"],
  ["24h", "24h"],
  ["7d", "7d"],
];
const WINDOW_TITLES: Record<OverviewWindow, string> = {
  "15m": "Last 15 minutes",
  "1h": "Last hour",
  "6h": "Last 6 hours",
  "24h": "Last 24 hours",
  "7d": "Last 7 days",
};
const WINDOW_NAMES: Record<OverviewWindow, string> = {
  "15m": "the last 15 minutes",
  "1h": "the last hour",
  "6h": "the last 6 hours",
  "24h": "the last 24 hours",
  "7d": "the last 7 days",
};
// Stop polling when nobody has touched the page for this long.
const IDLE_MS = 30 * 60000;
const STAGES: Record<string, string> = {
  queued: "Queued runs",
  run_reconciliation: "Run reconciliation",
  stop_cleanup: "Stop and cleanup",
  run_failures: "Runs Lux could not finish",
  schedule: "Scheduled starts",
  notification: "Notifications",
  usage_delivery: "Usage billing",
  retention: "Evidence retention",
  evidence_sweep: "Evidence cleanup",
  deleted_account: "Deleted accounts",
  run_admission: "Run admission",
  audit_stream: "Audit delivery",
  data_erasure: "Data erasure",
  private_connector: "Private connectors",
};

const count = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});
function duration(ms: number) {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${Number((ms / 1000).toFixed(ms < 10000 ? 2 : 1))} s`;
}
function ago(from: string | number, now: number) {
  const seconds = Math.max(
    0,
    Math.round((now - Number(new Date(from))) / 1000),
  );
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}
function age(seconds: number) {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}
// Seconds only where a 15-second bucket needs them.
function clock(time: number, window: OverviewWindow) {
  return new Intl.DateTimeFormat(undefined, {
    ...(window === "7d" ? { weekday: "short" } : {}),
    hour: "numeric",
    minute: "2-digit",
    ...(new Date(time).getSeconds() ? { second: "2-digit" } : {}),
  }).format(time);
}

// --- Polling -------------------------------------------------------------
// loading -> live (after each response, wait refreshSeconds, then fetch).
// live -> paused (hidden tab, idle, or the user); paused -> live refetches.
// A failed refresh keeps the last data and retries with backoff.
type Pause = "user" | "hidden" | "idle" | "limit";
type Feed = {
  data: Overview | null;
  fetching: boolean;
  error: string | null;
  paused: Pause | null;
  failures: number;
};

function useOverview(window: OverviewWindow, initial: Overview | null) {
  const [feed, setFeed] = useState<Feed>({
    data: initial,
    fetching: !initial,
    error: null,
    paused: null,
    failures: 0,
  });
  const lastActivity = useRef(Date.now());
  // One request at a time. A new window or unmount aborts it; nothing else does.
  const inflight = useRef<AbortController | null>(null);
  useEffect(() => () => inflight.current?.abort(), []);
  const refresh = useCallback(async () => {
    inflight.current?.abort();
    const controller = new AbortController();
    inflight.current = controller;
    const signal = controller.signal;
    setFeed((current) => ({ ...current, fetching: true }));
    try {
      const response = await fetch(`/api/operator/overview?window=${window}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        cache: "no-store",
      });
      const body = await response.json();
      if (response.status === 429)
        return setFeed((current) => ({
          ...current,
          fetching: false,
          paused: "limit",
          error: body.error,
        }));
      if (!response.ok) throw Error(body.error || "Refresh failed.");
      setFeed((current) => ({
        ...current,
        data: body,
        fetching: false,
        error: null,
        failures: 0,
      }));
    } catch (error) {
      if (signal.aborted) return;
      setFeed((current) => ({
        ...current,
        fetching: false,
        failures: current.failures + 1,
        error: error instanceof Error ? error.message : "Refresh failed.",
      }));
    }
  }, [window]);

  // A different window replaces the data; keep the old charts until it lands.
  const first = useRef(true);
  useEffect(() => {
    if (first.current && initial?.window === window) {
      first.current = false;
      return;
    }
    first.current = false;
    void refresh();
  }, [window, refresh, initial]);

  // Schedule the next refresh after each response while live.
  const { data, fetching, paused, failures } = feed;
  useEffect(() => {
    if (fetching || paused || !data) return;
    const base = data.refreshSeconds * 1000;
    const wait = failures ? Math.min(120000, base * 2 ** failures) : base;
    const timer = setTimeout(() => {
      if (Date.now() - lastActivity.current > IDLE_MS)
        return setFeed((current) => ({ ...current, paused: "idle" }));
      void refresh();
    }, wait);
    return () => clearTimeout(timer);
  }, [data, fetching, paused, failures, refresh]);

  // A hidden tab stops polling; coming back refreshes at once.
  const pausedRef = useRef<Pause | null>(null);
  pausedRef.current = paused;
  useEffect(() => {
    const active = () => {
      lastActivity.current = Date.now();
    };
    const visibility = () => {
      active();
      if (document.hidden) {
        if (!pausedRef.current)
          setFeed((current) => ({ ...current, paused: "hidden" }));
      } else if (pausedRef.current === "hidden") {
        setFeed((current) => ({ ...current, paused: null }));
        void refresh();
      }
    };
    const events = ["pointermove", "keydown", "wheel", "touchstart"] as const;
    for (const name of events)
      addEventListener(name, active, { passive: true });
    document.addEventListener("visibilitychange", visibility);
    return () => {
      for (const name of events) removeEventListener(name, active);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [refresh]);

  const resume = useCallback(() => {
    lastActivity.current = Date.now();
    setFeed((current) => ({ ...current, paused: null }));
    void refresh();
  }, [refresh]);
  const pause = useCallback(
    () => setFeed((current) => ({ ...current, paused: "user" })),
    [],
  );
  return { ...feed, pause, resume };
}

function useNow(interval: number, fallback: number) {
  const hydrated = useHydrated();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(timer);
  }, [interval]);
  return hydrated ? now : fallback;
}
const TICK_MS: Record<OverviewWindow, number> = {
  "15m": 3 * 60000,
  "1h": 15 * 60000,
  "6h": 3600000,
  "24h": 4 * 3600000,
  "7d": 86400000,
};

type TimeAxis = Axis & { window: OverviewWindow };
function tickTimes(window: OverviewWindow, anchor: number, spanMs: number) {
  const times: number[] = [];
  const tick = TICK_MS[window];
  // Labels at local midnight for daily ticks; others on round UTC multiples.
  const offset = window === "7d" ? new Date().getTimezoneOffset() * 60000 : 0;
  for (
    let time =
      Math.ceil((anchor - spanMs - tick + offset) / tick) * tick - offset;
    time <= anchor + spanMs * 0.25;
    time += tick
  )
    times.push(time);
  return times;
}

// --- Panels --------------------------------------------------------------

function Panel({
  title,
  aside,
  className,
  id,
  children,
}: {
  title: string;
  aside?: ReactNode;
  className?: string;
  id?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={className ? `overview-panel ${className}` : "overview-panel"}
      aria-label={title}
      id={id}
    >
      <header>
        <h2>{title}</h2>
        {aside && <div className="overview-aside">{aside}</div>}
      </header>
      {children}
    </section>
  );
}
const sum = (values: number[]) =>
  values.reduce((total, value) => total + value, 0);
// Below this many requests in a bucket, p95 is just the slowest request.
const FEW_REQUESTS = 3;

// The middle of the well-sampled minutes. With none, every minute counts.
function typical(
  traffic: Ready<"traffic">,
  pick: (item: Ready<"traffic">[number]) => number | null,
) {
  const values = (trusted: boolean) =>
    traffic
      .filter(
        (item) =>
          !trusted ||
          item.people + item.clientErrors + item.serverErrors >= FEW_REQUESTS,
      )
      .map(pick)
      .filter((value): value is number => value !== null)
      .sort((a, b) => a - b);
  const sorted = values(true).length ? values(true) : values(false);
  return sorted.length
    ? {
        middle: sorted[Math.floor(sorted.length / 2)]!,
        slowest: sorted.at(-1)!,
      }
    : null;
}

// One time axis for every series. One crosshair, one readout.
function Timeline({
  axis,
  data,
  now,
}: {
  axis: TimeAxis;
  data: Overview;
  now: number;
}) {
  const hover = useContext(Hover);
  const index = hover.index;
  const [automated, setAutomated] = useState(false);
  const [pointer, setPointer] = useState<number | null>(null);
  const [frame, width] = useWidth<HTMLDivElement>();
  const traffic = "data" in data.traffic ? data.traffic.data : null;
  const work = "data" in data.work ? data.work.data : null;
  const checks = "data" in data.synthetics ? data.synthetics.data : null;
  const series = traffic && {
    people: traffic.map((item) => item.people),
    clientErrors: traffic.map((item) => item.clientErrors),
    serverErrors: traffic.map((item) => item.serverErrors),
    automated: traffic.map((item) => item.automated),
    p95: traffic.map((item) => item.p95),
    p50: traffic.map((item) => item.p50),
  };
  const sparse = traffic?.map(
    (item) =>
      item.people + item.clientErrors + item.serverErrors < FEW_REQUESTS,
  );
  const runs = work && {
    started: work.runs.buckets.map((item) => item.started - item.failed),
    failed: work.runs.buckets.map((item) => item.failed),
  };
  const lanes = checks
    ? ([
        ["Every minute", checks.lanes.quick],
        ["Every 30 minutes", checks.lanes.full],
      ] as const)
    : null;
  const checkTotal = checks
    ? sum(checks.lanes.quick.map((item) => item.passed + item.failed))
    : 0;
  const checkFailed = checks
    ? sum(checks.lanes.quick.map((item) => item.failed))
    : 0;
  const total = (values: number[]) => count.format(sum(values));
  const minutes = axis.bucketMs / 60000;
  const unit =
    minutes < 1
      ? `${axis.bucketMs / 1000}s`
      : minutes < 60
        ? `${minutes}m`
        : `${minutes / 60}h`;
  const stamp = (value: number | null | undefined) =>
    value === null || value === undefined ? "–" : duration(value);
  const reading = (value: number | null | undefined) =>
    value == null ? "–" : <Readout value={value} text={duration(value)} />;
  const requests = (value: number = 0) => (
    <Readout value={value} text={count.format(value)} />
  );
  const describe = (cell: { passed: number; failed: number } | undefined) =>
    !cell || cell.passed + cell.failed === 0
      ? null
      : cell.failed
        ? `${cell.failed} failed`
        : "Passed";

  return (
    <section
      ref={frame}
      className="overview-panel overview-timeline"
      aria-label="Timeline"
      onPointerMove={(event: PointerEvent<HTMLElement>) =>
        setPointer(
          event.clientX - event.currentTarget.getBoundingClientRect().left,
        )
      }
      onPointerLeave={() => {
        setPointer(null);
        hover.set(null);
      }}
    >
      <Track
        title="Requests"
        legend={
          series && (
            <Legend
              items={[
                { key: "people", label: "People", value: total(series.people) },
                {
                  key: "clientErrors",
                  label: "Client errors",
                  value: total(series.clientErrors),
                },
                {
                  key: "serverErrors",
                  label: "Server errors",
                  value: total(series.serverErrors),
                },
                {
                  key: "automated",
                  label: "Automated",
                  value: total(series.automated),
                  off: !automated,
                  toggle: () => setAutomated(!automated),
                },
              ]}
            />
          )
        }
      >
        {series ? (
          <div className="overview-requests">
            <TimeChart
              axis={axis}
              height={176}
              ticks={false}
              whole
              label={`Requests per ${unit} over ${WINDOW_NAMES[axis.window]}: ${total(series.people)} from people, ${total(series.serverErrors)} server errors.`}
              format={(value) => compact.format(value)}
              bars={[
                { key: "people", label: "People", values: series.people },
                {
                  key: "clientErrors",
                  label: "Client errors",
                  values: series.clientErrors,
                },
                {
                  key: "serverErrors",
                  label: "Server errors",
                  values: series.serverErrors,
                },
                ...(automated
                  ? [
                      {
                        key: "automated",
                        label: "Automated",
                        values: series.automated,
                      },
                    ]
                  : []),
              ]}
            />
          </div>
        ) : (
          <Unavailable
            message={"error" in data.traffic ? data.traffic.error : ""}
          />
        )}
      </Track>
      {series && (
        <Track
          title="Latency"
          legend={
            <Legend
              items={[
                {
                  key: "p95",
                  label: "Typical p95",
                  value: stamp(typical(traffic, (item) => item.p95)?.middle),
                },
                {
                  key: "p50",
                  label: "Typical median",
                  value: stamp(typical(traffic, (item) => item.p50)?.middle),
                },
              ]}
            />
          }
        >
          <TimeChart
            axis={axis}
            height={112}
            ticks={false}
            label={`Function latency for people over ${WINDOW_NAMES[axis.window]}. Typical p95 ${stamp(typical(traffic, (item) => item.p95)?.middle)}.`}
            format={(value) => duration(value)}
            sparse={sparse}
            band={{ key: "p95", low: series.p50, high: series.p95 }}
            lines={[
              { key: "p50", label: "Median", values: series.p50 },
              { key: "p95", label: "p95", values: series.p95 },
            ]}
          />
        </Track>
      )}
      <Track
        title="Runs started"
        legend={
          runs && (
            <Legend
              items={[
                {
                  key: "runs",
                  label: "Started",
                  value: count.format(sum(runs.started) + sum(runs.failed)),
                },
                {
                  key: "serverErrors",
                  label: "Failed",
                  value: total(runs.failed),
                },
              ]}
            />
          )
        }
      >
        {runs ? (
          <TimeChart
            axis={axis}
            height={40}
            ticks={false}
            grid={false}
            label={`Runs started over ${WINDOW_NAMES[axis.window]}: ${count.format(sum(runs.started) + sum(runs.failed))}, ${total(runs.failed)} failed.`}
            format={(value) => compact.format(value)}
            bars={[
              { key: "runs", label: "Started", values: runs.started },
              { key: "serverErrors", label: "Failed", values: runs.failed },
            ]}
          />
        ) : (
          <Unavailable message={"error" in data.work ? data.work.error : ""} />
        )}
      </Track>
      <Track
        title="Synthetic checks"
        legend={
          checks && (
            <span className="overview-quiet">
              {checkTotal
                ? `${count.format(checkTotal - checkFailed)} of ${count.format(checkTotal)} passed`
                : "No checks in this period"}
            </span>
          )
        }
      >
        {lanes ? (
          <TimeChart
            axis={axis}
            height={14 + TICK_HEIGHT + 8}
            grid={false}
            label={`Synthetic checks over ${WINDOW_NAMES[axis.window]}: ${checkFailed ? `${checkFailed} failed` : "no failures"}.`}
            format={() => ""}
          >
            {({ x, plotTop, cell }) =>
              lanes[0][1].map((quick, bucket) => {
                const full = lanes[1][1][bucket];
                const ran =
                  quick.passed +
                  quick.failed +
                  (full?.passed || 0) +
                  (full?.failed || 0);
                if (!ran) return null;
                return (
                  <rect
                    key={bucket}
                    className="overview-cell"
                    data-failed={quick.failed || full?.failed ? "" : undefined}
                    data-dim={
                      index !== null && index !== bucket ? "" : undefined
                    }
                    x={x(axis.start + bucket * axis.bucketMs)}
                    y={plotTop + 2}
                    width={cell}
                    height={12}
                    rx={cell >= 5 ? 2 : 0}
                  />
                );
              })
            }
          </TimeChart>
        ) : (
          <Unavailable
            message={"error" in data.synthetics ? data.synthetics.error : ""}
          />
        )}
      </Track>
      {checks && checks.failures.length > 0 && (
        <Failures failures={checks.failures} now={now} />
      )}
      {index !== null && pointer !== null && (
        <div
          className="overview-tooltip"
          aria-hidden="true"
          data-side={pointer > width * 0.6 ? "left" : "right"}
          style={{ left: pointer }}
        >
          <p>
            {axis.local &&
              clock(axis.start + index * axis.bucketMs, axis.window)}
            {index === axis.buckets - 1 && <span>So far</span>}
          </p>
          {series && (
            <>
              <Row
                k="people"
                label="People"
                value={requests(series.people[index])}
              />
              {(series.clientErrors[index] || 0) > 0 && (
                <Row
                  k="clientErrors"
                  label="Client errors"
                  value={requests(series.clientErrors[index])}
                />
              )}
              {(series.serverErrors[index] || 0) > 0 && (
                <Row
                  k="serverErrors"
                  label="Server errors"
                  value={requests(series.serverErrors[index])}
                />
              )}
              {automated && (
                <Row
                  k="automated"
                  label="Automated"
                  value={requests(series.automated[index])}
                />
              )}
              <hr />
              <Row k="p95" label="p95" value={reading(series.p95[index])} />
              <Row k="p50" label="Median" value={reading(series.p50[index])} />
              {sparse?.[index] && series.p95[index] !== null && (
                <p className="overview-tooltip-note">
                  Too few requests to rely on
                </p>
              )}
            </>
          )}
          {(runs || lanes) && <hr />}
          {runs && (
            <Row
              k="runs"
              label="Runs started"
              value={`${count.format((runs.started[index] || 0) + (runs.failed[index] || 0))}${runs.failed[index] ? ` · ${runs.failed[index]} failed` : ""}`}
            />
          )}
          {lanes?.map(([name, lane]) => {
            const result = describe(lane[index]);
            return result ? (
              <Row
                key={name}
                k={lane[index]!.failed ? "serverErrors" : "pass"}
                label={name}
                value={result}
              />
            ) : null;
          })}
        </div>
      )}
    </section>
  );
}

// The same failure every minute is one problem, not a list of them.
function Failures({
  failures,
  now,
}: {
  failures: Ready<"synthetics">["failures"];
  now: number;
}) {
  const groups = new Map<
    string,
    { step: string; reason: string; count: number; first: string; last: string }
  >();
  for (const failure of failures) {
    const step = failure.failed.join(", ") || "Time limit";
    const reason = (failure.reason || "")
      .split("\n")[0]!
      .replace(/^[\w-]+: /, "");
    const key = `${step}\n${reason}`;
    const group = groups.get(key);
    if (!group)
      groups.set(key, {
        step,
        reason,
        count: 1,
        first: failure.at,
        last: failure.at,
      });
    else {
      group.count++;
      if (failure.at < group.first) group.first = failure.at;
      if (failure.at > group.last) group.last = failure.at;
    }
  }
  return (
    <ol className="overview-failures" id="failures">
      {[...groups.values()].map((group) => (
        <li key={`${group.step}\n${group.reason}`}>
          <span className="overview-dot" data-level="problem" />
          <span>
            <b>{group.step}</b>
            {group.reason && <span>{group.reason}</span>}
          </span>
          <span className="overview-quiet">
            {group.count === 1
              ? "Failed once"
              : `Failed ${group.count} times · first ${ago(group.first, now)}`}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Problems({
  problems,
  window,
  now,
}: {
  problems: Ready<"problems">;
  window: OverviewWindow;
  now: number;
}) {
  const minutes = Math.min(1440, OVERVIEW_WINDOWS[window].minutes);
  return (
    <Panel
      title="Errors and warnings"
      className="overview-problems"
      id="errors"
    >
      {problems.length === 0 ? (
        <p className="overview-quiet overview-footnote">
          No errors or warnings in {WINDOW_NAMES[window]}.
        </p>
      ) : (
        <ul>
          {problems.map((problem) => {
            const search = problem.text.split("{id}")[0]!.trim().slice(0, 200);
            const peak = Math.max(...problem.series, 1);
            return (
              <li key={`${problem.severity}-${problem.text}`}>
                <a
                  href={`/admin/logs?${new URLSearchParams({ text: search, minutes: String(minutes) })}`}
                  title={problem.text}
                >
                  <span
                    className="overview-dot"
                    data-level={
                      problem.severity === "error" ? "problem" : "warning"
                    }
                  />
                  <span className="overview-problem-text">{problem.text}</span>
                  <span className="overview-spark" aria-hidden="true">
                    {problem.series.map((value, index) => (
                      <i
                        key={index}
                        style={{
                          height: `${value ? Math.max(12, (value / peak) * 100) : 0}%`,
                        }}
                      />
                    ))}
                  </span>
                  <span className="overview-count">
                    <Readout
                      value={problem.count}
                      text={count.format(problem.count)}
                    />
                  </span>
                  <time dateTime={problem.lastSeen}>
                    {ago(problem.lastSeen, now)}
                  </time>
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

function Work({ work, now }: { work: Ready<"work">; now: number }) {
  const { reconciliation } = work;
  return (
    <Panel title="Background work" className="overview-work">
      <dl>
        <div>
          <dt>Runs in progress</dt>
          <dd>
            <Readout
              value={work.runs.active}
              text={count.format(work.runs.active)}
            />
          </dd>
        </div>
        <div>
          <dt>Runs paused or blocked</dt>
          <dd>
            <Readout
              value={work.runs.waiting}
              text={count.format(work.runs.waiting)}
            />
          </dd>
        </div>
        <div>
          <dt>Last reconciliation</dt>
          <dd data-level={reconciliation.failures ? "warning" : undefined}>
            {reconciliation.lastCompletedAt
              ? ago(reconciliation.lastCompletedAt, now)
              : "Never"}
            {reconciliation.failures > 0 &&
              ` · ${reconciliation.failures} failed`}
          </dd>
        </div>
        {work.backlogs.map((item) => (
          <div key={item.stage}>
            <dt>{STAGES[item.stage] || item.stage}</dt>
            <dd data-level={item.overdue ? "warning" : undefined}>
              <Readout value={item.pending} text={count.format(item.pending)} />{" "}
              waiting
              {item.oldestAgeSeconds > 0 &&
                ` · oldest ${age(item.oldestAgeSeconds)}`}
            </dd>
          </div>
        ))}
      </dl>
      {work.backlogs.length === 0 && (
        <p className="overview-quiet overview-footnote">Nothing is waiting.</p>
      )}
    </Panel>
  );
}

// How old the proof behind the headline is. No check starts a run, so the last
// successful one is the only sign that runs work.
function Proof({ data, now }: { data: Overview; now: number }) {
  const full =
    "data" in data.synthetics ? data.synthetics.data.latest.full : null;
  const runs = "data" in data.work ? data.work.data.runs : null;
  const facts = [
    full && `API, MCP and sign-in checked ${ago(full.checkedAt, now)}.`,
    runs &&
      (runs.lastSucceededAt
        ? `Last successful run ended ${ago(runs.lastSucceededAt, now)}.`
        : "No run has succeeded yet."),
  ].filter(Boolean);
  return facts.length ? <p>{facts.join(" ")}</p> : null;
}

// Totals for the whole window. They stay put while the pointer explores.
function Vitals({ data, now }: { data: Overview; now: number }) {
  const traffic = "data" in data.traffic ? data.traffic.data : null;
  const checks = "data" in data.synthetics ? data.synthetics.data : null;
  const work = "data" in data.work ? data.work.data : null;
  const time = WINDOW_TITLES[data.window];
  const people = traffic ? sum(traffic.map((item) => item.people)) : null;
  const errors = traffic ? sum(traffic.map((item) => item.serverErrors)) : null;
  const all = traffic
    ? sum(
        traffic.map(
          (item) => item.people + item.clientErrors + item.serverErrors,
        ),
      )
    : 0;
  const p95 = traffic ? typical(traffic, (item) => item.p95) : null;
  const quick = checks?.latest.quick;
  const failing =
    checks &&
    [checks.latest.quick, checks.latest.full].some(
      (item) => item && !item.passed,
    );
  const stopped = checks && (!quick || now - Date.parse(quick.at) > 180000);
  const runs = work ? sum(work.runs.buckets.map((item) => item.started)) : null;
  return (
    <dl className="overview-vitals">
      <div>
        <dt>Requests from people</dt>
        <dd>
          {people === null ? (
            "–"
          ) : (
            <Readout value={people} text={count.format(people)} />
          )}
        </dd>
        <dd>{time}</dd>
      </div>
      <div data-level={errors ? "problem" : undefined}>
        <dt>Server errors</dt>
        <dd>
          {errors === null ? (
            "–"
          ) : (
            <Readout value={errors} text={count.format(errors)} />
          )}
        </dd>
        <dd>
          {errors === null
            ? time
            : all
              ? `${((errors / all) * 100).toFixed(errors && errors / all < 0.001 ? 2 : 1)}% of requests`
              : "No requests"}
        </dd>
      </div>
      <div>
        <dt>Latency p95</dt>
        <dd>
          {p95 ? (
            <Readout value={p95.middle} text={duration(p95.middle)} />
          ) : (
            "–"
          )}
        </dd>
        <dd>{p95 ? `Typical · slowest ${duration(p95.slowest)}` : time}</dd>
      </div>
      <div data-level={failing || stopped ? "problem" : undefined}>
        <dt>Synthetic checks</dt>
        <dd>
          {!checks
            ? "–"
            : stopped
              ? "Stopped"
              : failing
                ? "Failing"
                : "Passing"}
        </dd>
        <dd>{quick ? `Last check ${ago(quick.at, now)}` : time}</dd>
      </div>
      <div>
        <dt>Runs started</dt>
        <dd>
          {runs === null ? (
            "–"
          ) : (
            <Readout value={runs} text={count.format(runs)} />
          )}
        </dd>
        <dd>
          {work ? (
            <>
              <Readout
                value={work.runs.active}
                text={count.format(work.runs.active)}
              />{" "}
              in progress
            </>
          ) : (
            time
          )}
        </dd>
      </div>
    </dl>
  );
}

function Live({
  feed,
  now,
}: {
  feed: ReturnType<typeof useOverview>;
  now: number;
}) {
  const reasons: Record<Pause, string> = {
    user: "Paused",
    hidden: "Paused",
    idle: "Paused after 30 minutes without activity",
    limit: "Paused at the refresh limit",
  };
  const updated = feed.data
    ? `Updated ${ago(feed.data.generatedAt, now)}`
    : "Loading";
  const label = feed.paused
    ? reasons[feed.paused]
    : feed.error
      ? `Refresh failed · ${updated}`
      : updated;
  return (
    <div
      className="overview-live"
      data-state={feed.paused ? "paused" : feed.error ? "failed" : "live"}
    >
      <span className="overview-pulse" aria-hidden="true" />
      <span role="status">{label}</span>
      {/* design-system: native button: a compact play/pause toggle for live updates. */}
      <button
        type="button"
        aria-label={feed.paused ? "Resume live updates" : "Pause live updates"}
        title={feed.paused ? "Resume live updates" : "Pause live updates"}
        onClick={feed.paused ? feed.resume : feed.pause}
      >
        {feed.paused ? <PlayIcon /> : <PauseIcon />}
      </button>
    </div>
  );
}

export default function AdminOverview({
  initial,
}: {
  initial: Overview | null;
}) {
  const [window, setWindow] = useState<OverviewWindow>(initial?.window || "1h");
  useEffect(() => {
    const requested = new URLSearchParams(location.search).get("window");
    if (requested && requested in OVERVIEW_WINDOWS && requested !== window)
      setWindow(requested as OverviewWindow);
    // Only the first render reads the address.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const choose = (next: OverviewWindow) => {
    setWindow(next);
    const url = new URL(location.href);
    url.searchParams.set("window", next);
    history.replaceState(null, "", url);
  };
  const feed = useOverview(window, initial);
  const hydrated = useHydrated();
  const now = useNow(1000, feed.data ? Date.parse(feed.data.generatedAt) : 0);
  const reduced = useReducedMotion();
  const [hover, setHover] = useState<number | null>(null);
  const data = feed.data;
  const axis = useMemo<TimeAxis | null>(() => {
    if (!data) return null;
    const bucketMs = data.bucketSeconds * 1000;
    const start = Date.parse(data.start);
    const buckets = Math.round((Date.parse(data.end) - start) / bucketMs);
    const spanMs = buckets * bucketMs - bucketMs;
    const anchor = Date.parse(data.generatedAt);
    return {
      window: data.window,
      start,
      bucketMs,
      buckets,
      spanMs,
      anchor,
      filling: true,
      ticks: tickTimes(data.window, anchor, spanMs),
      tickLabel: (time) => clock(time, data.window),
      live: !feed.paused,
      reduced,
      local: hydrated,
    };
  }, [data, feed.paused, reduced, hydrated]);
  // A new window has new buckets.
  useEffect(() => setHover(null), [data?.window]);
  const hoverValue = useMemo(() => ({ index: hover, set: setHover }), [hover]);
  const stale = data && data.window !== window;
  return (
    <main
      className="admin-main overview"
      aria-busy={feed.fetching}
      data-generated-at={data?.generatedAt}
    >
      <header className="overview-head">
        <div
          className="overview-status"
          data-level={data?.status.level || "unknown"}
        >
          <span
            className="overview-dot"
            data-level={data?.status.level || "unknown"}
          />
          <div>
            <h1>
              {data ? data.status.headline : "Loading production health…"}
            </h1>
            {data && data.status.details.length > 0 && (
              <p>
                {data.status.details.join(" ")}
                {(data.status.level === "problem" ||
                  data.status.level === "warning") && (
                  <>
                    {" "}
                    <a
                      href={
                        "data" in data.synthetics &&
                        data.synthetics.data.failures.length
                          ? "#failures"
                          : "#errors"
                      }
                    >
                      Show what failed
                    </a>
                  </>
                )}
              </p>
            )}
            {data && <Proof data={data} now={now} />}
          </div>
        </div>
        <div className="overview-controls">
          <FilterTabs
            label="Time range"
            variant="pills"
            value={window}
            options={WINDOW_LABELS}
            onChange={choose}
          />
          <Live feed={feed} now={now} />
          {data && (
            <a
              className="overview-open"
              href={data.consoleUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open Axiom"
              title="Open Axiom"
            >
              <OpenIcon />
            </a>
          )}
        </div>
      </header>
      {!data && feed.error && <p role="alert">{feed.error}</p>}
      {data && axis && (
        <Hover.Provider value={hoverValue}>
          <div className="overview-grid-layout" data-stale={stale || undefined}>
            <Vitals data={data} now={now} />
            <Timeline axis={axis} data={data} now={now} />
            {"data" in data.problems ? (
              <Problems
                problems={data.problems.data}
                window={data.window}
                now={now}
              />
            ) : (
              <Panel
                title="Errors and warnings"
                className="overview-problems"
                id="errors"
              >
                <Unavailable message={data.problems.error} />
              </Panel>
            )}
            {"data" in data.work ? (
              <Work work={data.work.data} now={now} />
            ) : (
              <Panel title="Background work" className="overview-work">
                <Unavailable message={data.work.error} />
              </Panel>
            )}
          </div>
        </Hover.Provider>
      )}
    </main>
  );
}
