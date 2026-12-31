"use client";

import { Readout } from "./uiarc/animated-counter/animated-counter";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Hover,
  MiniChart,
  Legend,
  Row,
  TimeChart,
  Track,
  Unavailable,
  useHydrated,
  useReducedMotion,
  type Axis,
} from "./admin-charts.tsx";
import { Detail, Timestamp, exact } from "./admin-detail.tsx";
import { CheckLane, checkLabels, interval } from "./admin-checks.tsx";
import { AdminTabs, AdminValue } from "./admin-tabs.tsx";
import { Button, LinkButton } from "./arc/button.tsx";
import { ArrowRightIcon, OpenIcon, PauseIcon, PlayIcon } from "./icons.tsx";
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
function clock(time: number, window: OverviewWindow) {
  const date = new Date(time).toISOString();
  return window === "7d"
    ? date.slice(5, 10)
    : date.slice(11, window === "15m" ? 19 : 16);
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
  receivedAt?: number;
};

function useOverview(window: OverviewWindow, initial: Overview | null) {
  const [feed, setFeed] = useState<Feed>({
    data: initial,
    fetching: !initial,
    error: null,
    paused: null,
    failures: 0,
  });
  const [due, setDue] = useState<number | null>(null);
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
      if (signal.aborted || inflight.current !== controller) return;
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
        receivedAt: Date.now(),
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

  // A different window replaces the data.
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
    setDue(Date.now() + wait);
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
  return {
    ...feed,
    due,
    pause,
    resume,
    cancel: () => inflight.current?.abort(),
  };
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

  for (
    let time = Math.ceil((anchor - spanMs - tick) / tick) * tick;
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

const people = (item: Ready<"traffic">[number]) =>
  item.people + item.clientErrors + item.serverErrors - item.automatedFailures;

// Both tiers contribute to the summary. A gap is not a passing check.
function checkCounts(checks: Ready<"synthetics"> | null) {
  const results = checks ? [...checks.lanes.quick, ...checks.lanes.full] : [];
  const failed = sum(results.map((item) => item.failed));
  return { failed, total: failed + sum(results.map((item) => item.passed)) };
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

  const traffic = "data" in data.traffic ? data.traffic.data : null;
  const work = "data" in data.work ? data.work.data : null;
  const checks = "data" in data.synthetics ? data.synthetics.data : null;

  const series = traffic && {
    human: traffic.map(people),
    bots: traffic.map((t) => t.automated + t.automatedFailures),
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
        [checkLabels.quick, checks.lanes.quick],
        [checkLabels.full, checks.lanes.full],
      ] as const)
    : null;
  const selected = (values: number[]) =>
    index === null ? sum(values) : values[index]!;
  const from = axis.start + (index ?? 0) * axis.bucketMs;
  const to = index === null ? Date.parse(data.end) : from + axis.bucketMs;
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
  const describe = (cell: { passed: number; failed: number } | undefined) =>
    !cell || cell.passed + cell.failed === 0
      ? null
      : cell.failed
        ? `${cell.failed} failed`
        : "Passed";

  const item = index === null ? null : traffic?.[index];
  const errors = item
    ? item.serverErrors + item.clientErrors + item.automatedClientErrors
    : 0;
  const requests = item
    ? item.people + item.clientErrors + item.serverErrors + item.automated
    : 0;
  const bots = item ? item.automated + item.automatedFailures : 0;
  const until = Math.min(to, Date.parse(data.generatedAt));
  const inspection = index !== null && (
    <>
      <strong>
        {interval(from, to)}
        {until < to ? " · Partial" : ""}
      </strong>
      {item && (
        <>
          <div>
            {count.format(requests)} requests ·{" "}
            {requests
              ? ((100 * errors) / requests).toLocaleString("en-US", {
                  maximumFractionDigits: 3,
                }) + "% errors"
              : "No traffic"}
          </div>
          <Row
            k="people"
            label="People"
            value={count.format(requests - bots)}
          />
          <Row k="automated" label="Automated" value={count.format(bots)} />
          <Row
            k="clientErrors"
            label="Client errors"
            value={count.format(errors - item.serverErrors)}
          />
          <Row
            k="serverErrors"
            label="Server errors"
            value={count.format(item.serverErrors)}
          />
          {item.serverErrors > 0 &&
            "data" in data.failures &&
            data.failures.data[index]?.map((f) => (
              <div key={f.status + f.route}>
                {f.count} × HTTP {f.status} {f.route}
              </div>
            ))}
          <div>
            p50 {stamp(item.p50)} · p95 {stamp(item.p95)} · p99{" "}
            {stamp(item.p99)}
          </div>
          {sparse?.[index] && item.p95 !== null && (
            <div>Too few requests to rely on</div>
          )}
        </>
      )}
      {runs && (
        <Row
          k="runs"
          label="Runs started"
          value={
            count.format(runs.started[index]! + runs.failed[index]!) +
            " · " +
            runs.failed[index] +
            " failed"
          }
        />
      )}
      {lanes?.map(([name, lane]) => (
        <Row
          key={name}
          k={lane[index]!.failed ? "serverErrors" : "pass"}
          label={name}
          value={describe(lane[index]) ?? "No checks"}
        />
      ))}
      {until > from && (
        <a
          href={
            "/admin/logs?" +
            new URLSearchParams({
              start: new Date(from).toISOString(),
              end: new Date(until).toISOString(),
            })
          }
        >
          View logs for this interval
        </a>
      )}
    </>
  );
  return (
    <section className="overview-panel overview-timeline" aria-label="Timeline">
      <div className="overview-selection" aria-live="polite">
        <Detail
          info={
            <>
              <strong>Start</strong>
              <div>{exact(from)}</div>
              <strong>Through</strong>
              <div>{exact(until)}</div>
            </>
          }
        >
          <AdminValue>{interval(from, to)}</AdminValue>
        </Detail>
        {hover.pinned ? (
          <Button size="sm" variant="ghost" onClick={() => hover.set(null)}>
            Clear selection
          </Button>
        ) : (
          <span>{unit} per bar</span>
        )}
      </div>
      <Track
        title={unit === "1m" ? "Requests per minute" : "Requests per " + unit}
        legend={
          series && (
            <Legend
              items={[
                {
                  key: "people",
                  label: "People",
                  value: count.format(selected(series.human)),
                },
                {
                  key: "clientErrors",
                  label: "Client errors",
                  value: count.format(selected(series.clientErrors)),
                },
                {
                  key: "automated",
                  label: "Automated",
                  value: count.format(selected(series.bots)),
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
              inspection={inspection}
              axis={axis}
              height={116}
              ticks={false}
              whole
              label={`Requests per ${unit} over ${WINDOW_NAMES[axis.window]}: ${total(series.human)} from people, ${total(series.serverErrors)} server errors.`}
              format={(value) => compact.format(value)}
              bars={[
                { key: "people", label: "People", values: series.people },
                {
                  key: "clientErrors",
                  label: "Client errors",
                  values: series.clientErrors,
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
          title="Server errors"
          legend={
            <Legend
              items={[
                {
                  key: "serverErrors",
                  label: "Errors",
                  value: count.format(selected(series.serverErrors)),
                },
              ]}
            />
          }
        >
          <TimeChart
            inspection={inspection}
            axis={axis}
            height={48}
            ticks={false}
            whole
            label={
              total(series.serverErrors) +
              " server errors over " +
              WINDOW_NAMES[axis.window]
            }
            format={(v) => compact.format(v)}
            bars={[
              {
                key: "serverErrors",
                label: "Errors",
                values: series.serverErrors,
              },
            ]}
          />
        </Track>
      )}
      {series && (
        <Track
          title="Latency"
          legend={
            <Legend
              items={[
                {
                  key: "p95",
                  label: index === null ? "Typical p95" : "p95",
                  value: stamp(
                    index === null
                      ? typical(traffic, (item) => item.p95)?.middle
                      : series.p95[index],
                  ),
                },
                {
                  key: "p50",
                  label: index === null ? "Typical median" : "Median",
                  value: stamp(
                    index === null
                      ? typical(traffic, (item) => item.p50)?.middle
                      : series.p50[index],
                  ),
                },
              ]}
            />
          }
        >
          <TimeChart
            inspection={inspection}
            axis={axis}
            height={80}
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
                  value: count.format(
                    selected(runs.started) + selected(runs.failed),
                  ),
                },
                {
                  key: "serverErrors",
                  label: "Failed",
                  value: count.format(selected(runs.failed)),
                },
              ]}
            />
          )
        }
      >
        {runs ? (
          <TimeChart
            inspection={inspection}
            axis={axis}
            height={80}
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
      {checks && checks.failures.length > 0 && (
        <Failures failures={checks.failures} now={now} />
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
            <Detail
              info={
                <>
                  <strong>First failure</strong>
                  <div>{exact(group.first)}</div>
                  <strong>Latest failure</strong>
                  <div>{exact(group.last)}</div>
                </>
              }
            >
              {group.count === 1
                ? "Failed once"
                : `Failed ${group.count} times · first ${ago(group.first, now)}`}
            </Detail>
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
      aside={
        <LinkButton size="sm" variant="ghost" href="/admin/logs">
          View logs <ArrowRightIcon />
        </LinkButton>
      }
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
                <div className="admin-problem-row">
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
                    <span className="admin-severity">
                      {problem.severity === "error" ? "Error" : "Warning"}
                    </span>
                    <span className="overview-problem-text">
                      {problem.text}
                    </span>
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
                      <AdminValue>{count.format(problem.count)}</AdminValue>
                    </span>
                  </a>
                  <Timestamp at={problem.lastSeen}>
                    {ago(problem.lastSeen, now)}
                  </Timestamp>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

function Work({
  work,
  now,
  checks,
}: {
  work: Ready<"work">;
  now: number;
  checks: Overview["synthetics"];
}) {
  const { reconciliation } = work;
  const { total, failed } = checkCounts("data" in checks ? checks.data : null);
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
            {reconciliation.lastCompletedAt ? (
              <Timestamp at={reconciliation.lastCompletedAt}>
                {ago(reconciliation.lastCompletedAt, now)}
              </Timestamp>
            ) : (
              "Never"
            )}
            {reconciliation.failures > 0 &&
              ` · ${reconciliation.failures} failed`}
          </dd>
        </div>
        {"data" in checks && (
          <div>
            <dt>Synthetic checks</dt>
            <dd>
              <AdminValue>
                {total
                  ? total - failed + " of " + total + " passed"
                  : "No checks"}
              </AdminValue>
            </dd>
          </div>
        )}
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
    </Panel>
  );
}

// How old the proof behind the headline is. No check starts a run, so the last
// successful one is the only sign that runs work.
function Proof({ data, now }: { data: Overview; now: number }) {
  const full =
    "data" in data.synthetics ? data.synthetics.data.latest.full : null;
  const runs = "data" in data.work ? data.work.data.runs : null;
  return full || runs ? (
    <p>
      {full && (
        <>
          API, MCP and sign-in checked{" "}
          <Timestamp at={full.checkedAt}>{ago(full.checkedAt, now)}</Timestamp>
          .{" "}
        </>
      )}
      {runs &&
        (runs.lastSucceededAt ? (
          <>
            Last successful run ended{" "}
            <Timestamp at={runs.lastSucceededAt}>
              {ago(runs.lastSucceededAt, now)}
            </Timestamp>
            .
          </>
        ) : (
          "No run has succeeded yet."
        ))}
    </p>
  ) : null;
}

function Vitals({ data }: { data: Overview }) {
  const { index } = useContext(Hover);
  const traffic = "data" in data.traffic ? data.traffic.data : null;
  const work = "data" in data.work ? data.work.data : null;
  const prev = data.comparison;
  const before = "data" in prev.traffic ? prev.traffic.data : null;
  const metrics = [
    [
      "Requests from people",
      traffic?.map(people),
      before && sum(before.map(people)),
    ],
    [
      "Server errors",
      traffic?.map((t) => t.serverErrors),
      before && sum(before.map((t) => t.serverErrors)),
    ],
    [
      "Latency · p95",
      traffic?.map((t) => t.p95),
      before && typical(before, (t) => t.p95)?.middle,
    ],
    [
      "Runs started",
      work?.runs.buckets.map((t) => t.started),
      "data" in prev.runs ? prev.runs.data : null,
    ],
  ] as const;
  return (
    <dl className="overview-vitals" data-count="4">
      {metrics.map(([label, values, prior], i) => {
        const current =
          i === 2
            ? traffic && typical(traffic, (t) => t.p95)?.middle
            : values && sum(values.map((v) => v ?? 0));
        const value = index === null ? current : values?.[index];
        const format = (v: number) => (i === 2 ? duration(v) : count.format(v));
        const delta = current != null && prior != null ? current - prior : null;
        const sign = delta && delta > 0 ? "+" : "";
        return (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              <AdminValue>{value == null ? "–" : format(value)}</AdminValue>
              {values && (
                <MiniChart values={values} bars={i === 3 || i === 1} />
              )}
            </dd>
            {delta !== null && current != null && prior != null && (
              <dd
                className="admin-comparison"
                style={{ visibility: index === null ? "visible" : "hidden" }}
              >
                <Detail
                  info={
                    <>
                      <strong>
                        {label} · {sign}
                        {delta < 0 ? "−" : ""}
                        {format(Math.abs(delta))}
                      </strong>
                      <div>Previous · {format(prior)}</div>
                      <div>
                        {interval(Date.parse(prev.start), Date.parse(prev.end))}
                      </div>
                      <div>Current · {format(current)}</div>
                      <div>
                        {interval(
                          Date.parse(data.start),
                          Date.parse(data.generatedAt),
                        )}
                      </div>
                    </>
                  }
                >
                  {prior
                    ? sign + ((100 * delta) / prior).toFixed(1) + "%"
                    : delta
                      ? "New"
                      : "No change"}{" "}
                  vs prior
                </Detail>
              </dd>
            )}
          </div>
        );
      })}
    </dl>
  );
}

function Jobs({
  work,
  queued,
  now,
}: {
  work: Ready<"work">;
  queued: boolean;
  now: number;
}) {
  const jobs = work.runs.jobs.filter((j) => (j.state === "queued") === queued);
  return (
    <>
      <strong>{queued ? "Longest waits" : "Active agents"} · now</strong>
      {queued && (
        <div>
          {Array.from(
            new Map(jobs.map((j) => [j.source, j.amount])),
            ([name, n]) => name + " " + n,
          ).join(" · ")}
        </div>
      )}
      {jobs.slice(0, queued ? 5 : 10).map((j) => (
        <div key={j.id}>
          {j.agent ?? j.id} {j.repository} · {queued ? "waiting" : j.state}{" "}
          {age(Math.max(0, Math.floor((now - Date.parse(j.since)) / 1000)))}
        </div>
      ))}
      {!jobs.length && (
        <div>{queued ? "No queued jobs" : "No active agents"}</div>
      )}
    </>
  );
}

function Incident({ data }: { data: Overview }) {
  const checks = "data" in data.synthetics ? data.synthetics.data : null;
  const failures =
    checks?.failures.filter((f) => !f.reason?.startsWith("Waiting:")) ?? [];
  const latest = failures[0] && checks?.latest[failures[0].tier];
  return (
    <>
      <strong>{data.status.headline}</strong>
      {failures.length > 0 && (
        <div>
          Affected ·{" "}
          {Array.from(
            new Set(
              failures.flatMap((f) => (f.failed.length ? f.failed : [f.tier])),
            ),
          ).join(", ")}
        </div>
      )}
      {failures
        .slice(0, 3)
        .reverse()
        .map((f) => (
          <div key={f.at + f.tier}>
            {new Date(f.at).toISOString().slice(5, 19).replace("T", " ")} UTC ·{" "}
            {f.reason || f.failed.join(", ")}
          </div>
        ))}
      {checks?.recovery && (
        <div>
          Latest recovery attempt · {checks.recovery.recovery}
          <br />
          {exact(checks.recovery.at)}
        </div>
      )}
      {latest ? (
        <div>
          Latest check · {latest.passed ? "Passed" : "Failed"}
          <br />
          {exact(latest.checkedAt)}
        </div>
      ) : null}
    </>
  );
}

// Wake at the deadline's second boundaries, independent of the page clock.
function Countdown({ due }: { due: number }) {
  const [, tick] = useState(0);
  const remaining = due - Date.now();
  const seconds = Math.max(0, Math.ceil(remaining / 1000));
  useEffect(() => {
    if (!seconds) return;
    const timer = setTimeout(
      () => tick((n) => n + 1),
      Math.max(1, due - Date.now() - (seconds - 1) * 1000),
    );
    return () => clearTimeout(timer);
  }, [due, seconds]);
  return <>Next refresh in {seconds}s</>;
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
      <Button
        aria-label={feed.paused ? "Resume live updates" : "Pause live updates"}
        onClick={feed.paused ? feed.resume : feed.pause}
        icon={feed.paused ? <PlayIcon /> : <PauseIcon />}
      />
      <Detail
        info={
          <>
            <strong>Last successful refresh</strong>
            <div>
              {feed.data
                ? exact(feed.receivedAt ?? feed.data.generatedAt)
                : "None"}
            </div>
            <div>
              {feed.paused ? (
                reasons[feed.paused]
              ) : feed.fetching ? (
                "Refreshing…"
              ) : feed.due ? (
                <Countdown due={feed.due} />
              ) : (
                label
              )}
            </div>
          </>
        }
      >
        {feed.paused ? "Paused" : "Live"}
      </Detail>
      {(feed.error || feed.paused === "idle") && (
        <span role="status">{label}</span>
      )}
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
    if (next === window) return;
    select(null);
    feed.cancel();
    setWindow(next);
    const url = new URL(location.href);
    url.searchParams.set("window", next);
    history.replaceState(null, "", url);
  };
  const feed = useOverview(window, initial);
  const hydrated = useHydrated();
  const now = useNow(1000, feed.data ? Date.parse(feed.data.generatedAt) : 0);
  const reduced = useReducedMotion();
  const [selection, select] = useState<{
    at: number;
    source: string;
    pinned: boolean;
    window: OverviewWindow;
  } | null>(null);
  const data = feed.data;
  const switching = data !== null && data.window !== window && feed.fetching;
  const axis = useMemo<TimeAxis | null>(() => {
    if (!data) return null;
    const bucketMs = data.bucketSeconds * 1000;
    const start = Date.parse(data.start);
    const buckets = Math.round((Date.parse(data.end) - start) / bucketMs);
    // Freeze drift and show both edge buckets while inspecting.
    const inspectingBucket =
      selection &&
      selection.window === data.window &&
      selection.at >= start &&
      selection.at < Date.parse(data.end);
    const spanMs = (buckets - (inspectingBucket ? 0 : 1)) * bucketMs;
    const anchor = Date.parse(inspectingBucket ? data.end : data.generatedAt);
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
      live: !feed.paused && !inspectingBucket,
      reduced,
      local: hydrated,
    };
  }, [data, feed.paused, reduced, hydrated, selection?.source]);
  // Pin a UTC interval, not its position in the rolling window.
  const hoverValue = useMemo(() => {
    const index =
      axis && selection?.window === axis.window
        ? (selection.at - axis.start) / axis.bucketMs
        : -1;
    const valid = axis && index >= 0 && index < axis.buckets;
    return {
      index: valid ? index : null,
      source: valid ? selection?.source : undefined,
      pinned: (valid && selection?.pinned) || false,
      set: (i: number | null, source = "chart", pinned = false) =>
        select(
          i === null || !axis
            ? null
            : {
                at: axis.start + i * axis.bucketMs,
                source,
                pinned,
                window: axis.window,
              },
        ),
    };
  }, [selection, axis]);
  const inspecting = selection !== null;
  useEffect(() => {
    if (!inspecting) return;
    const outside = (event: Event) => {
      if (
        !(
          event.target instanceof Element &&
          event.target.closest(
            ".overview-strip,.overview-chart,.overview-selection,.admin-interactive",
          )
        )
      )
        select(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") select(null);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [inspecting]);
  const checks =
    data && "data" in data.synthetics ? data.synthetics.data : null;
  const work = data && "data" in data.work ? data.work.data : null;
  const queue = work?.backlogs.find((item) => item.stage === "queued");

  return (
    <main
      className="admin-main overview admin-overview"
      data-window={data?.window}
      aria-busy={feed.fetching}
      data-generated-at={data?.generatedAt}
    >
      <div className="admin-heading">
        <h1>Overview</h1>
        <Live feed={feed} now={now} />
        {data && (
          <LinkButton
            icon={<OpenIcon />}
            href="/api/operator/logs/open"
            target="_blank"
            rel="noopener noreferrer"
          >
            Open Axiom
          </LinkButton>
        )}
        <div className="overview-controls">
          <AdminTabs
            label="Time range"
            value={window}
            options={WINDOW_LABELS}
            onChange={choose}
          />
        </div>
      </div>
      <header
        className="admin-bar"
        style={{ visibility: switching ? "hidden" : "visible" }}
      >
        <div
          className="overview-status"
          data-level={data?.status.level || "unknown"}
        >
          <span
            className="overview-dot"
            data-level={data?.status.level || "unknown"}
          />
          <div>
            <h2>
              {data ? (
                <Detail info={<Incident data={data} />}>
                  {data.status.headline}
                </Detail>
              ) : (
                "Loading production health…"
              )}
            </h2>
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
            {work && (
              <dl className="overview-queue">
                <div>
                  <dt>Active runs now</dt>
                  <dd>
                    <Detail
                      info={<Jobs work={work} queued={false} now={now} />}
                    >
                      <AdminValue>
                        {count.format(
                          Math.max(0, work.runs.active - (queue?.pending ?? 0)),
                        )}
                      </AdminValue>
                    </Detail>
                  </dd>
                </div>
                <div>
                  <dt>Queued now</dt>
                  <dd>
                    <Detail info={<Jobs work={work} queued={true} now={now} />}>
                      <AdminValue>
                        {count.format(queue?.pending ?? 0)}
                      </AdminValue>
                    </Detail>
                  </dd>
                </div>
                <div>
                  <dt>Oldest wait</dt>
                  <dd>
                    <Detail info={<Jobs work={work} queued={true} now={now} />}>
                      <AdminValue>
                        {queue ? age(queue.oldestAgeSeconds) : "–"}
                      </AdminValue>
                    </Detail>
                  </dd>
                </div>
              </dl>
            )}
          </div>
        </div>
        {data && axis && (
          <Hover.Provider value={hoverValue}>
            <div className="overview-services">
              <h2>
                Service health{" "}
                <span>
                  {hoverValue.index === null
                    ? "Checks passed"
                    : "Selected interval"}
                </span>
              </h2>
              {checks ? (
                <>
                  {(["quick", "full"] as const).map((tier) => (
                    <CheckLane
                      key={tier}
                      tier={tier}
                      axis={axis}
                      checks={checks}
                    />
                  ))}
                </>
              ) : (
                <Unavailable
                  message={
                    "error" in data.synthetics ? data.synthetics.error : ""
                  }
                />
              )}
            </div>
          </Hover.Provider>
        )}
      </header>
      {feed.error && (
        <p role="alert">
          {feed.error}
          {data && data.window !== window && !feed.fetching
            ? ` Showing ${WINDOW_NAMES[data.window]}.`
            : ""}
        </p>
      )}
      {data && axis && (
        <Hover.Provider value={hoverValue}>
          <div
            className="overview-grid-layout"
            style={{ visibility: switching ? "hidden" : "visible" }}
          >
            <Vitals data={data} />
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
              <Work work={data.work.data} now={now} checks={data.synthetics} />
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
