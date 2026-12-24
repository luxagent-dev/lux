"use client";

import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { FilterTabs } from "../web/filter-tabs";
import { EYE, eyeSpots, fromCenter, groupSpots } from "./eye-layout";
import { RESULTS, type Report } from "./reports";
import styles from "./evidence.module.css";

type View = "eye" | "app" | "result";
const VIEWS = [
  ["eye", "All"],
  ["app", "By app"],
  ["result", "By result"],
] as const;

const count = (reports: Report[], result: Report["result"]) =>
  reports.filter((report) => report.result === result).length;

// Every report is one cell. Together they draw the Lux eye: reports that were
// not clearly right sit around the pupil, then the more severe bugs, then the
// rest. The other views sort the same cells into rows.
export function ReportEye({ reports }: { reports: Report[] }) {
  const field = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>("eye");
  const [narrow, setNarrow] = useState(false);
  const [pinned, setPinned] = useState(() =>
    Math.max(
      reports.findIndex(({ replay }) => replay),
      0,
    ),
  );
  const [hovered, setHovered] = useState<number>();
  const active = hovered ?? pinned;
  const report = reports[active]!;

  useEffect(() => {
    const query = matchMedia("(max-width: 900px)");
    const read = () => setNarrow(query.matches);
    read();
    query.addEventListener("change", read);
    return () => query.removeEventListener("change", read);
  }, []);

  const groups =
    view === "eye"
      ? []
      : view === "app"
        ? [...new Set(reports.map(({ app }) => app))]
            .map((app) => ({
              label: app,
              members: indexes(reports, (item) => item.app === app),
            }))
            .sort((a, b) => b.members.length - a.members.length)
        : (["real", "arguable", "wrong"] as const)
            .map((result) => ({
              label: RESULTS[result],
              members: indexes(reports, (item) => item.result === result),
            }))
            .filter(({ members }) => members.length);
  const columns = narrow ? 14 : 24;
  const layout = groupSpots(
    groups.map(({ members }) => members.length),
    columns,
    narrow ? 1 : 0,
  );
  const spots =
    view === "eye"
      ? eyeSpots
      : reports.map((_, index) => {
          const group = groups.findIndex(({ members }) =>
            members.includes(index),
          );
          return layout.groups[group]!.spots[
            groups[group]!.members.indexOf(index)
          ]!;
        });
  const rows = view === "eye" ? EYE.rows : layout.rows;
  // Arrow keys follow what is on screen, row by row.
  const order = spots
    .map((spot, index) => ({ ...spot, index }))
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map(({ index }) => index);

  function nearest(event: PointerEvent) {
    const cells = field.current!;
    const box = cells.getBoundingClientRect();
    const pitch = parseFloat(
      getComputedStyle(cells).getPropertyValue("--pitch"),
    );
    const x = (event.clientX - box.left) / pitch - 0.5;
    const y = (event.clientY - box.top) / pitch - 0.5;
    let best: number | undefined;
    let distance = event.pointerType === "touch" ? 2 : 0.75;
    spots.forEach((spot, index) => {
      const away = Math.hypot(spot.x - x, spot.y - y);
      if (away < distance) {
        distance = away;
        best = index;
      }
    });
    return best;
  }
  function move(event: KeyboardEvent) {
    const at = order.indexOf(pinned);
    const spot = spots[pinned]!;
    const vertical = (direction: 1 | -1) => {
      const others = order.filter(
        (index) => (spots[index]!.y - spot.y) * direction > 0,
      );
      const row =
        direction > 0
          ? Math.min(...others.map((index) => spots[index]!.y))
          : Math.max(...others.map((index) => spots[index]!.y));
      return others
        .filter((index) => spots[index]!.y === row)
        .sort(
          (a, b) =>
            Math.abs(spots[a]!.x - spot.x) - Math.abs(spots[b]!.x - spot.x),
        )[0];
    };
    const next = {
      ArrowRight: order[at + 1],
      ArrowLeft: order[at - 1],
      ArrowDown: vertical(1),
      ArrowUp: vertical(-1),
      Home: order[0],
      End: order.at(-1),
    }[event.key];
    if (!/^(Arrow|Home|End)/.test(event.key)) return;
    event.preventDefault();
    setHovered(undefined);
    if (next !== undefined) setPinned(next);
  }

  return (
    <div className={styles.eyeFigure}>
      <FilterTabs
        label="Arrange the reports"
        variant="pills"
        value={view}
        options={VIEWS}
        onChange={setView}
      />
      <div className={styles.field} data-view={view} style={{ "--rows": rows }}>
        <div
          ref={field}
          className={styles.cells}
          role="listbox"
          tabIndex={0}
          aria-label="Bug reports"
          aria-activedescendant={`report-${pinned}`}
          onKeyDown={move}
          onPointerMove={(event) => {
            if (event.pointerType !== "touch") setHovered(nearest(event));
          }}
          onPointerLeave={() => setHovered(undefined)}
          onClick={(event) => {
            const cell = nearest(event as unknown as PointerEvent);
            if (cell !== undefined) setPinned(cell);
          }}
        >
          {reports.map((item, index) => (
            <span
              key={item.id}
              id={`report-${index}`}
              role="option"
              aria-selected={index === pinned}
              aria-label={`${item.title}. ${item.app}. ${RESULTS[item.result]}.`}
              className={styles.cell}
              data-result={item.result}
              data-severity={item.severity}
              data-active={index === active || undefined}
              style={{
                "--x": spots[index]!.x,
                "--y": spots[index]!.y,
                "--delay": `${Math.round(fromCenter(eyeSpots[index]!) * 28)}ms`,
              }}
            />
          ))}
        </div>
        <p className={styles.pupil} aria-hidden={view !== "eye"}>
          <strong>
            {count(reports, "real")} of {reports.length}
          </strong>
          were real bugs
        </p>
        {groups.map(({ label, members }, index) => (
          <p
            key={label}
            className={styles.groupLabel}
            style={{ "--y": layout.groups[index]!.top }}
          >
            <span>{label}</span>
            <span>{members.length}</span>
          </p>
        ))}
      </div>
      <ul className={styles.legend}>
        <li data-result="real" data-severity="medium">
          Real, medium severity
        </li>
        <li data-result="real" data-severity="low">
          Real, low severity
        </li>
        {count(reports, "arguable") > 0 && (
          <li data-result="arguable">Arguable</li>
        )}
        {count(reports, "wrong") > 0 && <li data-result="wrong">Wrong</li>}
      </ul>
      <div className={styles.reportDetail}>
        <h2>{report.title}</h2>
        <p className={styles.reportFacts}>
          <span data-result={report.result} data-severity={report.severity}>
            {RESULTS[report.result]}
          </span>
          <span>{report.app}</span>
          {report.replay && (
            <a className={styles.textLink} href={report.replay}>
              Watch the replay
            </a>
          )}
        </p>
        <p>{report.saw}</p>
        <p className={styles.quiet}>{report.why}</p>
        {report.wrongDetail && (
          <p className={styles.quiet}>
            <strong>What the report got wrong.</strong> {report.wrongDetail}
          </p>
        )}
      </div>
    </div>
  );
}

function indexes(reports: Report[], keep: (report: Report) => boolean) {
  return reports.flatMap((report, index) => (keep(report) ? [index] : []));
}
