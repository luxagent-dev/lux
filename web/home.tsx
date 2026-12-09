import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { PlusIcon } from "./icons.tsx";
import { SpendMeter, StatusBadge } from "./ui.tsx";
import { Placeholder } from "./loading.tsx";
import {
  date,
  relativeDate,
  type RequestFn,
  type RunSummary,
  type State,
} from "./model.ts";
import type { Finding } from "../src/domain.ts";
import type { WorkspaceSummary } from "../src/workspace-summary.ts";
import { failureSurface } from "../src/finding-reading.ts";
import { runFinished } from "../src/run-transitions.ts";
import { centsText } from "../src/pricing.ts";
import { siteHost } from "../src/site.ts";

const REVIEW_ROWS = 5;
const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;
const shortDay = (day: string) =>
  new Date(`${day}T12:00:00`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });

// A finding as the Findings page lists it.
type ReviewItem = Pick<Finding, "id" | "title" | "surface"> & {
  severity?: Finding["severity"];
  readAt?: string;
  occurrenceCount?: number;
};

type Loaded<T> = { value?: T; error?: string };

// Reads one home request again whenever the workspace changes.
function useHomeRead<T>(read: () => Promise<T>, revision: unknown) {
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

// Which runs need the user, and which are working.
export function homeRuns(state: Pick<State, "runs" | "agents">) {
  const runs = [...state.runs].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  const agents = new Set(state.agents.map((agent) => agent.id));
  const latest = new Set<string>();
  const waiting: RunSummary[] = [];
  const running: RunSummary[] = [];
  for (const run of runs) {
    const first = !latest.has(run.agentId);
    latest.add(run.agentId);
    if (run.budgetPauseCents && !runFinished(run)) waiting.push(run);
    else if (!runFinished(run) && run.state !== "blocked") running.push(run);
    else if (
      run.state === "blocked" &&
      first &&
      agents.has(run.agentId) &&
      !run.repairFindingId
    )
      waiting.push(run);
  }
  return { waiting, running, latest: runs.slice(0, 5) };
}

export function Home({
  state,
  request,
  create,
  firstTest,
}: {
  state: State;
  request: RequestFn;
  create: () => void;
  // Shown instead of the dashboard until the workspace has an agent or a run.
  firstTest: ReactNode;
}) {
  const timeZone = useMemo(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    [],
  );
  const summary = useHomeRead(
    () =>
      request<WorkspaceSummary>(
        `/api/summary?timeZone=${encodeURIComponent(timeZone)}`,
      ),
    state.revision,
  );
  const review = useHomeRead(
    () =>
      request<{ items: ReviewItem[]; total: number }>(
        "/api/findings/search",
        "POST",
        {
          feedStatus: "needs_review",
          page: 1,
          pageSize: REVIEW_ROWS,
        },
      ),
    state.revision,
  );
  const { waiting, running, latest } = useMemo(() => homeRuns(state), [state]);
  const site = (run: RunSummary) => {
    const origin = state.projects.find(
      (project) => project.id === run.projectId,
    )?.origin;
    try {
      return origin ? siteHost(new URL(origin).host) : undefined;
    } catch {
      return undefined;
    }
  };
  const nextRun = state.agents
    .map((agent) => agent.nextRunAt)
    .filter((value): value is number => !!value && value > Date.now())
    .sort((a, b) => a - b)[0];
  const nextRunText = nextRun
    ? `Next run ${relativeDate(new Date(nextRun).toISOString()).replace(/^(Today|Yesterday)/, (day) => day.toLowerCase())}`
    : undefined;

  if (!state.agents.length && !state.runs.length) return <>{firstTest}</>;

  const reviewTotal = review.value?.total ?? 0;
  const needs = waiting.length + reviewTotal;
  const ready = !!review.value || !!review.error;
  const quiet = ready && needs === 0;
  return (
    <div className="home" data-home-ready={ready || undefined}>
      <header className="page-top home-top">
        <div>
          {ready ? (
            <h1>
              {needs === 0
                ? "Nothing needs you"
                : needs === 1
                  ? "1 thing needs you"
                  : `${needs} things need you`}
            </h1>
          ) : (
            <Placeholder width={240} size="title" />
          )}
          {quiet ? (
            <p>
              {running.length
                ? `${plural(running.length, "run")} ${running.length === 1 ? "is" : "are"} testing now.`
                : (nextRunText && `${nextRunText}.`) ||
                  "No runs are scheduled."}
            </p>
          ) : null}
        </div>
        <Button
          id="new-agent"
          className="primary-action"
          icon={<PlusIcon />}
          onClick={create}
        >
          Create agent
        </Button>
      </header>
      <div className="home-grid">
        <div className="home-queue">
          {waiting.length ? (
            <HomeSection title="Runs waiting on you" count={waiting.length}>
              {waiting.map((run) => (
                <WaitingRun key={run.id} run={run} site={site(run)} />
              ))}
            </HomeSection>
          ) : null}
          {review.error && !review.value ? (
            <HomeSection title="Findings to review">
              <HomeError message={review.error} retry={review.retry} />
            </HomeSection>
          ) : reviewTotal ? (
            <HomeSection
              title="Findings to review"
              count={reviewTotal}
              link={
                reviewTotal > REVIEW_ROWS
                  ? { href: "#findings", label: `All ${reviewTotal} findings` }
                  : undefined
              }
            >
              {review.value!.items.map((item) => (
                <ReviewRow key={item.id} item={item} />
              ))}
            </HomeSection>
          ) : null}
          {running.length ? (
            <HomeSection
              title="Running now"
              count={running.length}
              note={quiet ? undefined : nextRunText}
            >
              {running.map((run) => (
                <a className="home-row" href={`#run/${run.id}`} key={run.id}>
                  <span className="home-live" role="img" aria-label="Running" />
                  <span className="home-row-text">
                    <span className="name">{run.agentName}</span>
                    <span className="sub">
                      {[
                        site(run),
                        `Started ${relativeDate(run.createdAt).replace(/^(Today|Yesterday)/, (day) => day.toLowerCase())}`,
                        ...(run.actions ? [plural(run.actions, "action")] : []),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                </a>
              ))}
            </HomeSection>
          ) : null}
          {quiet && latest.length ? (
            <HomeSection
              title="Latest runs"
              link={{ href: "#runs", label: "All runs" }}
            >
              {latest.map((run) => (
                <a className="home-row" href={`#run/${run.id}`} key={run.id}>
                  <span className="home-row-text">
                    <span className="name">{run.agentName}</span>
                    <span className="sub">
                      {[site(run), date(run.createdAt)]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                  <StatusBadge value={run.regressionResult || run.state} />
                </a>
              ))}
            </HomeSection>
          ) : null}
        </div>
        <aside className="home-ledger" aria-labelledby="home-ledger-title">
          <h3 id="home-ledger-title">Last 30 days</h3>
          {summary.value ? (
            <Ledger summary={summary.value} running={running.length} />
          ) : summary.error ? (
            <HomeError message={summary.error} retry={summary.retry} />
          ) : (
            <p role="status" className="home-loading">
              Loading…
            </p>
          )}
          {state.usage ? (
            <section className="home-stat">
              <SpendMeter
                label="Spent this month"
                spent={state.usage.usedCents + state.usage.reservedCents}
                limit={state.usage.monthlyCents}
                value={`${centsText(state.usage.usedCents + state.usage.reservedCents)} / ${centsText(state.usage.monthlyCents)}`}
              />
            </section>
          ) : null}
        </aside>
      </div>
    </div>
  );
}

function HomeSection({
  title,
  count,
  note,
  link,
  children,
}: {
  title: string;
  count?: number;
  note?: string;
  link?: { href: string; label: string };
  children: ReactNode;
}) {
  return (
    <section className="home-section">
      <header>
        <h3>
          {title}
          {count === undefined ? null : (
            <span className="home-count">{count}</span>
          )}
        </h3>
        {note ? <span className="home-note">{note}</span> : null}
        {link ? <a href={link.href}>{link.label}</a> : null}
      </header>
      <div className="home-rows">{children}</div>
    </section>
  );
}

function HomeError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className="home-error">
      <p role="alert" className="form-error">
        {message}
      </p>
      <Button variant="secondary" onClick={retry}>
        Retry
      </Button>
    </div>
  );
}

function WaitingRun({ run, site }: { run: RunSummary; site?: string }) {
  const paused = run.budgetPauseCents;
  return (
    <div className="home-row">
      <span className="home-row-text">
        <a className="name" href={`#run/${run.id}`}>
          {run.agentName}
        </a>
        <span className="sub">
          {[
            site,
            paused
              ? "Paused at its budget"
              : run.stopReason || "Could not finish",
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        {paused ? (
          <SpendMeter
            className="home-row-meter"
            label="Spent"
            spent={paused}
            limit={paused}
            value={`${centsText(paused)} / ${centsText(paused)}`}
          />
        ) : null}
      </span>
      <LinkButton variant="secondary" href={`#run/${run.id}`}>
        {paused ? "Raise budget" : "Open run"}
      </LinkButton>
    </div>
  );
}

function ReviewRow({ item }: { item: ReviewItem }) {
  const seen = item.occurrenceCount ?? 1;
  return (
    <div className="home-row" data-finding-id={item.id}>
      {item.readAt ? null : (
        <span className="unread-dot" role="img" aria-label="Unread" />
      )}
      <span className="home-row-text">
        <a className="name" href={`#finding/${item.id}`}>
          {item.title}
        </a>
        <span className="sub">
          {item.severity ? <StatusBadge value={item.severity} /> : null}
          <span>{failureSurface(item.surface).label}</span>
          {seen > 1 ? <span>Seen {seen} times</span> : null}
        </span>
      </span>
      <LinkButton variant="secondary" href={`#finding/${item.id}`}>
        Review
      </LinkButton>
    </div>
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
  const total = (key: "found" | "fixed" | "runs") =>
    days.reduce((sum, day) => sum + day[key], 0);
  const [hover, setHover] = useState<number>();
  const peak = Math.max(1, ...days.flatMap((day) => [day.found, day.fixed]));
  const runPeak = Math.max(1, ...days.map((day) => day.runs));
  const openPeak = Math.max(1, ...days.map((day) => day.open));
  // A step line: the count holds for the whole day, then changes.
  const line = days
    .map((day, index) => {
      const y = 1 - day.open / openPeak;
      return `${index ? "L" : "M"}${index} ${y} L${index + 1} ${y}`;
    })
    .join(" ");
  const shown = hover === undefined ? undefined : days[hover];
  return (
    <>
      <section className="home-stat">
        <h4 className="metric-label">Open bugs</h4>
        <div className="home-figure">
          <strong>{summary.openBugs}</strong>
          {summary.openHigh ? <span>{summary.openHigh} high</span> : null}
        </div>
        <svg
          className="home-trend"
          viewBox="0 -0.08 30 1.16"
          preserveAspectRatio="none"
          role="img"
          aria-label={`Open bugs went from ${days[0]?.open ?? 0} to ${summary.openBugs} in 30 days`}
        >
          <path d={line} />
        </svg>
      </section>
      <section className="home-stat">
        <div className="home-pair">
          <div>
            <h4 className="metric-label">
              <i className="home-swatch" data-series="found" />
              Found
            </h4>
            <strong>{total("found")}</strong>
          </div>
          <div>
            <h4 className="metric-label">
              <i className="home-swatch" data-series="fixed" />
              Fixed
            </h4>
            <strong>{total("fixed")}</strong>
          </div>
        </div>
        <div
          className="home-mirror"
          role="img"
          aria-label={`${plural(total("found"), "bug")} found and ${total("fixed")} fixed in 30 days, by day`}
          onPointerLeave={() => setHover(undefined)}
        >
          {days.map((day, index) => (
            <div
              className="home-mirror-day"
              key={day.date}
              data-active={hover === index || undefined}
              onPointerEnter={() => setHover(index)}
            >
              <span data-series="found">
                <i style={{ height: `${(day.found / peak) * 100}%` }} />
              </span>
              <span data-series="fixed">
                <i style={{ height: `${(day.fixed / peak) * 100}%` }} />
              </span>
            </div>
          ))}
        </div>
        <div className="home-axis" aria-hidden="true">
          {shown ? (
            <span>
              {shortDay(shown.date)} · {shown.found} found · {shown.fixed} fixed
            </span>
          ) : (
            <>
              <span>{days[0] ? shortDay(days[0].date) : ""}</span>
              <span>Today</span>
            </>
          )}
        </div>
      </section>
      <section className="home-stat">
        <h4 className="metric-label">Runs</h4>
        <div className="home-figure">
          <strong>{total("runs")}</strong>
          {running ? <span>{running} running now</span> : null}
        </div>
        <div
          className="home-bars"
          role="img"
          aria-label={`${plural(total("runs"), "run")} in 30 days, by day`}
        >
          {days.map((day) => (
            <i
              key={day.date}
              title={`${shortDay(day.date)} · ${plural(day.runs, "run")}`}
              style={{ height: `${(day.runs / runPeak) * 100}%` }}
            />
          ))}
        </div>
      </section>
    </>
  );
}
