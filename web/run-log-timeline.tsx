import { runLogStatus } from "../src/run-log-status.ts";
import type { RunLog, RunLogPage } from "../src/run-logs.ts";

export const clock = (value: string) =>
  new Date(value).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
export const count = (value: number) => value.toLocaleString();
export const records = (value: number) =>
  `${count(value)} ${value === 1 ? "record" : "records"}`;

// The chart of a run's records over time. Charts are drawn here, not in
// the components that use them.
export function RunLogTimeline({
  timeline,
}: {
  timeline: NonNullable<RunLogPage["timeline"]>;
}) {
  const peak = Math.max(1, ...timeline.bins.map((bin) => bin.count));
  const total = timeline.bins.reduce((sum, bin) => sum + bin.count, 0);
  const failed = timeline.bins.reduce((sum, bin) => sum + bin.failed, 0);
  const from = Date.parse(timeline.from),
    to = Date.parse(timeline.to);
  return (
    <figure className="run-logs-timeline">
      {/* Drawn with SVG attributes: the page's content policy allows no inline styles. */}
      <svg
        className="run-logs-bars"
        role="img"
        aria-label={`${records(total)} between ${clock(timeline.from)} and ${clock(timeline.to)}. ${count(failed)} failed.`}
        viewBox={`0 0 ${timeline.bins.length * 10} 56`}
        preserveAspectRatio="none"
      >
        {timeline.bins.map((bin, index) => {
          const height = bin.count ? Math.max(3, (bin.count / peak) * 46) : 0;
          const failedHeight = bin.count
            ? (bin.failed / bin.count) * height
            : 0;
          return (
            <g key={index}>
              <rect
                className="run-logs-bin-bar"
                x={index * 10 + 1}
                y={56 - height}
                width={8}
                height={height}
              />
              {failedHeight ? (
                <rect
                  className="run-logs-bin-failed"
                  x={index * 10 + 1}
                  y={56 - failedHeight}
                  width={8}
                  height={failedHeight}
                />
              ) : null}
              {bin.linked ? (
                <rect
                  className="run-logs-bin-linked"
                  x={index * 10 + 1}
                  y={0}
                  width={8}
                  height={3}
                />
              ) : null}
            </g>
          );
        })}
      </svg>
      <figcaption>
        <span>{clock(timeline.from)}</span>
        {to - from > 120_000 ? (
          <span>{clock(new Date((from + to) / 2).toISOString())}</span>
        ) : null}
        <span>{clock(timeline.to)}</span>
      </figcaption>
    </figure>
  );
}

// Only the loaded pages have individual timestamps and record IDs.
export const isRequest = (log: RunLog) =>
  log.type === "network" || log.type === "http";

export function RequestTicks({
  data,
  open,
  select,
}: {
  data: RunLogPage;
  open?: string;
  select: (id: string) => void;
}) {
  const requests = data.logs.filter(isRequest);
  if (!data.timeline || !requests.length) return null;
  const { from, to } = data.timeline;
  const start = Date.parse(from);
  const span = Date.parse(to) - start;
  return (
    <figure className="run-logs-timeline">
      <svg className="request-ticks" aria-label="Loaded requests">
        {requests.map((log, index) => {
          const x = span ? ((Date.parse(log.at) - start) / span) * 100 : 0;
          const label = [
            clock(log.at),
            log.verb,
            log.host,
            log.path,
            log.status,
          ]
            .filter(Boolean)
            .join(" ");
          return (
            <g
              key={log.id}
              role="button"
              tabIndex={index === 0 ? 0 : -1}
              aria-label={label}
              aria-pressed={open === log.id}
              data-status={runLogStatus(log.status)}
              onClick={() => select(log.id)}
              onKeyDown={(event) => {
                if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
                  event.preventDefault();
                  const next =
                    event.key === "ArrowRight"
                      ? event.currentTarget.nextElementSibling
                      : event.currentTarget.previousElementSibling;
                  if (next instanceof SVGElement) next.focus();
                }
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  select(log.id);
                }
              }}
            >
              <title>{label}</title>
              <line
                x1={x + "%"}
                x2={x + "%"}
                y1="0"
                y2="100%"
                stroke="transparent"
                strokeWidth="10"
              />
              <line
                x1={x + "%"}
                x2={x + "%"}
                y1={log.status && log.status >= 400 ? "25%" : "55%"}
                y2="100%"
                stroke="currentColor"
                strokeWidth="2"
              />
            </g>
          );
        })}
      </svg>
      <figcaption>
        <span>{clock(from)}</span>
        {span >= 1000 ? <span>{clock(to)}</span> : null}
      </figcaption>
    </figure>
  );
}
