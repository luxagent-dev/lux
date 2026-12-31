import { useContext, useLayoutEffect, useRef } from "react";
import type { Overview } from "./admin-overview.tsx";
import { Hover, type Axis } from "./admin-charts.tsx";
import { AdminValue } from "./admin-tabs.tsx";

type Checks = Extract<Overview["synthetics"], { data: unknown }>["data"];
type Tier = keyof Checks["lanes"];
export const checkLabels = { quick: "Website", full: "Website + services" };

export function interval(start: number, end: number) {
  const a = new Date(start).toISOString(),
    b = new Date(end).toISOString();
  const precision =
    a.slice(17, 19) === "00" && b.slice(17, 19) === "00" ? 16 : 19;
  return (
    a.slice(0, 10) +
    " " +
    a.slice(11, precision) +
    " – " +
    (a.slice(0, 10) === b.slice(0, 10) ? "" : b.slice(0, 10) + " ") +
    b.slice(11, precision) +
    " UTC"
  );
}

function CheckTip({
  row,
  index,
  lines,
}: {
  row: HTMLDivElement | null;
  index: number;
  lines: string[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const anchor = row?.children[index],
      tip = ref.current;
    if (!row || !anchor || !tip) return;
    const position = () => {
      const rect = anchor.getBoundingClientRect();
      const gap = 8;
      const left = rect.left + (rect.width - tip.offsetWidth) / 2;
      const top = rect.top - gap - tip.offsetHeight;
      tip.style.left =
        Math.max(gap, Math.min(innerWidth - tip.offsetWidth - gap, left)) +
        "px";
      tip.style.top =
        Math.max(
          gap,
          Math.min(
            innerHeight - tip.offsetHeight - gap,
            top < gap ? rect.bottom + gap : top,
          ),
        ) + "px";
      tip.style.visibility =
        rect.bottom < 0 || rect.top > innerHeight ? "hidden" : "visible";
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(row);
    observer.observe(tip);
    addEventListener("scroll", position, true);
    addEventListener("resize", position);
    return () => {
      observer.disconnect();
      removeEventListener("scroll", position, true);
      removeEventListener("resize", position);
    };
  }, [row, index]);
  return (
    <div ref={ref} className="overview-check-tip" role="tooltip">
      {lines.map((line, i) => (
        <div key={i}>{line}</div>
      ))}
    </div>
  );
}

export function CheckLane({
  checks,
  tier,
  axis,
}: {
  checks: Checks;
  tier: Tier;
  axis: Axis;
}) {
  const hover = useContext(Hover);
  const row = useRef<HTMLDivElement>(null);
  const cells = checks.lanes[tier];
  const index = hover.index ?? cells.length - 1;
  const cell = cells[index]!;
  const start = axis.start + axis.bucketMs * index,
    end = start + axis.bucketMs;
  const status = cell.failed ? "Failed" : cell.passed ? "Passed" : "No checks";
  const lines = [checkLabels[tier] + " · " + status, interval(start, end)];
  if (cell.failed || cell.passed)
    lines.push(cell.passed + " passed · " + cell.failed + " failed");
  if (index === cells.length - 1) lines.push("Partial interval");
  if (cell.failed) {
    const failure = checks.failures.find(
      (f) =>
        f.tier === tier &&
        Date.parse(f.at) >= start &&
        Date.parse(f.at) < end &&
        !f.reason?.startsWith("Waiting:"),
    );
    const detail =
      failure?.reason?.split("\n")[0] || failure?.failed.join(", ");
    if (detail)
      lines.push(detail.length > 160 ? detail.slice(0, 160) + "…" : detail);
  }
  const totals =
    hover.index === null
      ? cells.reduce(
          (sum, c) => ({
            passed: sum.passed + c.passed,
            failed: sum.failed + c.failed,
          }),
          { passed: 0, failed: 0 },
        )
      : cell;
  const total = totals.passed + totals.failed;
  function at(x: number) {
    const rect = row.current!.getBoundingClientRect();
    return Math.max(
      0,
      Math.min(
        cells.length - 1,
        Math.floor(((x - rect.left) * cells.length) / rect.width),
      ),
    );
  }
  const selected = hover.source === tier;
  return (
    <div className="overview-lane">
      <span>{checkLabels[tier]}</span>
      <div
        ref={row}
        role="slider"
        tabIndex={0}
        className="overview-strip"
        aria-label={checkLabels[tier] + " checks"}
        aria-description={
          tier === "full" ? "Website, API, MCP and sign-in" : undefined
        }
        aria-valuemin={1}
        aria-valuemax={cells.length}
        aria-valuenow={index + 1}
        aria-valuetext={lines.join(", ")}
        onPointerMove={(e) => {
          if (e.pointerType === "mouse" && !hover.pinned)
            hover.set(at(e.clientX), tier);
        }}
        onPointerLeave={() => {
          if (selected && !hover.pinned) hover.set(null);
        }}
        onFocus={(e) => {
          if (!hover.pinned && e.currentTarget.matches(":focus-visible"))
            hover.set(index, tier);
        }}
        onBlur={() => {
          if (selected && !hover.pinned) hover.set(null);
        }}
        onClick={(e) => {
          const next = at(e.clientX);
          hover.set(
            selected && hover.pinned && next === index ? null : next,
            tier,
            true,
          );
        }}
        onKeyDown={(e) => {
          const next: Record<string, number> = {
            ArrowLeft: index - 1,
            ArrowDown: index - 1,
            ArrowRight: index + 1,
            ArrowUp: index + 1,
            Home: 0,
            End: cells.length - 1,
            Enter: index,
            " ": index,
          };
          const value = next[e.key];
          if (value === undefined) return;
          e.preventDefault();
          hover.set(
            hover.pinned && ["Enter", " "].includes(e.key)
              ? null
              : Math.max(0, Math.min(cells.length - 1, value)),
            tier,
            true,
          );
        }}
      >
        {cells.map((c, i) => (
          <i
            key={i}
            aria-hidden="true"
            className="overview-cell"
            data-failed={c.failed || undefined}
            data-empty={(!c.passed && !c.failed) || undefined}
            data-selected={i === hover.index || undefined}
          />
        ))}
      </div>
      <AdminValue>
        {total ? ((100 * totals.passed) / total).toFixed(1) + "%" : "–"}
      </AdminValue>
      {selected && <CheckTip row={row.current} index={index} lines={lines} />}
    </div>
  );
}
