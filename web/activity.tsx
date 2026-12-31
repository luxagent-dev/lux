import { SettingRoot } from "./ui";
import { useEffect, useMemo, useState } from "react";

import { Button } from "./arc/button.tsx";
import { SpendMeter } from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
import {
  relativeDate,
  waitingRuns,
  type RequestFn,
  type State,
} from "./model.ts";
import type { WorkspaceSummary } from "../src/workspace-summary.ts";
import { runFinished } from "../src/run-transitions.ts";
import { ledgerChart, monthSpend, shortDay } from "./activity-chart.ts";

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

type Loaded<T> = { value?: T; error?: string };

// Reads one request again whenever the workspace changes.
function useRead<T>(read: () => Promise<T>, revision: unknown) {
  const [result, setResult] = useState<Loaded<T>>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    read().then(
      (value) => current && setResult({ value }),
      (cause) =>
        current &&
        setResult((previous) => ({
          value: previous.value,
          error:
            cause instanceof Error ? cause.message : "Could not load this.",
        })),
    );
    return () => {
      current = false;
    };
    // read is stable for a given revision and attempt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision, attempt]);
  return { ...result, retry: () => setAttempt((value) => value + 1) };
}

/** What the last 30 days held: open bugs, found and fixed, runs and spend. */
export function ActivityDialog({
  state,
  request,
  close,
}: {
  state: State;
  request: RequestFn;
  close: () => void;
}) {
  const timeZone = useMemo(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    [],
  );
  const summary = useRead(
    () =>
      request<WorkspaceSummary>(
        `/api/summary?timeZone=${encodeURIComponent(timeZone)}`,
      ),
    state.revision,
  );
  const waiting = new Set(waitingRuns(state).map((run) => run.id));
  const running = state.runs.filter(
    (run) =>
      !runFinished(run) && run.state !== "blocked" && !waiting.has(run.id),
  ).length;
  const nextRun = state.agents
    .map((agent) => agent.nextRunAt)
    .filter((value): value is number => !!value && value > Date.now())
    .sort((a, b) => a - b)[0];
  return (
    <SettingRoot open onOpenChange={(open) => !open && close()}>
      <DialogFrame
        id="activity"
        title="Last 30 days"
        description={
          nextRun
            ? `Next run ${relativeDate(new Date(nextRun).toISOString()).replace(/^(Today|Yesterday)/, (day) => day.toLowerCase())}.`
            : "No runs are scheduled."
        }
        onClose={close}
      >
        <div className="activity-ledger">
          {summary.value ? (
            <Ledger summary={summary.value} running={running} />
          ) : summary.error ? (
            <div className="activity-error">
              <p role="alert" className="form-error">
                {summary.error}
              </p>
              <Button onClick={summary.retry}>Retry</Button>
            </div>
          ) : (
            <p role="status" className="activity-loading">
              Loading…
            </p>
          )}
          {state.usage ? (
            <section className="activity-stat" data-ledger="spend">
              <SpendMeter
                label="Spent this month"
                {...monthSpend(state.usage)}
              />
            </section>
          ) : null}
        </div>
      </DialogFrame>
    </SettingRoot>
  );
}

function Ledger({
  summary,
  running,
}: {
  summary: WorkspaceSummary;
  running: number;
}) {
  const { days } = summary;
  const chart = ledgerChart(days);
  const [hover, setHover] = useState<number>();
  const shown = hover === undefined ? undefined : days[hover];
  return (
    <>
      <section className="activity-stat">
        <h4 className="metric-label">Open bugs</h4>
        <div className="activity-figure">
          <strong>{summary.openBugs}</strong>
          {summary.openHigh ? (
            <span>{`${summary.openHigh} high severity`}</span>
          ) : null}
        </div>
        <svg
          className="activity-trend"
          viewBox="0 -0.08 30 1.16"
          preserveAspectRatio="none"
          role="img"
          aria-label={`Open bugs went from ${days[0]?.open ?? 0} to ${summary.openBugs} in 30 days`}
        >
          <path d={chart.line} data-ledger="line" />
        </svg>
      </section>
      <section className="activity-stat">
        <div className="activity-pair">
          <div>
            <h4 className="metric-label">
              <i className="activity-swatch" data-series="found" />
              Found
            </h4>
            <strong data-ledger="found-total">{chart.found}</strong>
          </div>
          <div>
            <h4 className="metric-label">
              <i className="activity-swatch" data-series="fixed" />
              Fixed
            </h4>
            <strong data-ledger="fixed-total">{chart.fixed}</strong>
          </div>
        </div>
        <div
          className="activity-mirror"
          role="img"
          aria-label={`${plural(chart.found, "bug")} found and ${chart.fixed} fixed in 30 days, by day`}
          onPointerLeave={() => setHover(undefined)}
        >
          {chart.bars.map(({ day, found, fixed }, index) => (
            <div
              className="activity-mirror-day"
              key={day.date}
              data-active={hover === index || undefined}
              data-empty={!(day.found || day.fixed) || undefined}
              onPointerEnter={() => setHover(index)}
            >
              <span data-series="found">
                <i style={{ height: found }} data-ledger="found" />
              </span>
              <span data-series="fixed">
                <i style={{ height: fixed }} data-ledger="fixed" />
              </span>
            </div>
          ))}
        </div>
      </section>
      <section className="activity-stat">
        <h4 className="metric-label">Runs</h4>
        <div className="activity-figure">
          <strong data-ledger="runs-total">{chart.runs}</strong>
          {running ? <span>{`${running} running now`}</span> : null}
        </div>
        <div
          className="activity-bars"
          role="img"
          aria-label={`${plural(chart.runs, "run")} in 30 days, by day`}
        >
          {chart.bars.map(({ day, runs }) => (
            <i
              key={day.date}
              title={`${shortDay(day.date)} · ${plural(day.runs, "run")}`}
              style={{ height: runs }}
              data-ledger="runs"
              data-empty={!day.runs || undefined}
            />
          ))}
        </div>
        <div className="activity-axis" aria-hidden="true">
          {shown ? (
            <span>
              {shortDay(shown.date)} · {shown.found} found · {shown.fixed} fixed
              · {plural(shown.runs, "run")}
            </span>
          ) : (
            <>
              <span data-ledger="first-day">{chart.firstDay}</span>
              <span>Today</span>
            </>
          )}
        </div>
      </section>
    </>
  );
}
