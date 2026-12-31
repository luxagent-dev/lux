"use client";

import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { Readout } from "../../web/uiarc/animated-counter/animated-counter";
import type { Run } from "./content/types.ts";
import type { ConsoleState } from "./console-parts.tsx";
import { Icon } from "./icons.tsx";

/* What the tables and pages of agents, runs and reviews share. The names follow the dashboard. */

export const small = "text-[#858585]";
export const rule = "border-b border-white/[0.05]";

/** The heading of a table, with its search and filters under it. */
export function PageHead({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="px-4 pb-2 pt-5 lg:px-6 lg:pt-6">
      <h3
        data-title
        tabIndex={-1}
        className="font-sans text-[1.625rem] font-[650] leading-[2rem] tracking-[-0.01em] text-ink outline-none"
      >
        {title}
      </h3>
      {children && (
        <div className="mt-4 flex flex-wrap items-center gap-2">{children}</div>
      )}
    </div>
  );
}

/** The names of the columns. A phone stacks the values, so they are left out there. */
export function Columns({ names, cols }: { names: string[]; cols: string }) {
  return (
    <div
      aria-hidden="true"
      className={`mx-6 hidden h-9 items-center gap-x-4 lg:grid ${rule} ${cols} ${small}`}
    >
      {names.map((name) => (
        <span key={name} className="text-[max(0.8125rem,12px)]">
          {name}
        </span>
      ))}
    </div>
  );
}

export type Look = "running" | "done" | "blocked";
export const lookOf = (r: Run, running: boolean): Look =>
  running ? "running" : r.stopped ? "blocked" : "done";
const NAMES: Record<Look, string> = {
  running: "Running",
  done: "Completed",
  blocked: "Blocked",
};

export function State({ look, name }: { look: Look; name?: string }) {
  return (
    <span className="flex items-center gap-2 whitespace-nowrap text-[#a4a4a2]">
      {look === "running" ? (
        <span
          aria-hidden="true"
          className="spin size-[0.9375rem] shrink-0 rounded-full border-[0.125rem] border-[#262626] border-t-[#c4c4c2]"
        />
      ) : (
        <Icon
          name={look === "done" ? "check" : "alert"}
          className={`size-[1.0625rem] shrink-0 ${look === "done" ? "text-success" : "text-warning"}`}
        />
      )}
      {name ?? NAMES[look]}
    </span>
  );
}

/** What kind of run it was, and what came of it. */
export const typeOf = (r: Run) => (r.checks ? "Verify" : "Scan");
export function resultOf(r: Run, running: boolean) {
  if (running) return "—";
  if (r.stopped) return "Did not finish";
  if (r.checks) return "Fix verified";
  const n = r.findings.length;
  return n ? `${n} ${n === 1 ? "bug" : "bugs"} found` : "No bugs found";
}
/** The same, as the filter names it. */
export const outcomeOf = (r: Run) =>
  r.findings.length && !r.stopped ? "Bugs found" : resultOf(r, false);

/** The views of one agent or run. */
export function Tabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
}: {
  label: string;
  tabs: readonly (readonly [T, number?])[];
  value: T;
  onChange: (value: T) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  // on a narrow phone the tabs scroll sideways, and the open one stays in view
  useEffect(() => {
    const on = box.current?.querySelector<HTMLElement>(
      '[aria-selected="true"]',
    );
    if (on) box.current!.scrollLeft = on.offsetLeft - 16;
  }, [value]);
  const move = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const at = tabs.findIndex(([name]) => name === value);
    const next = (at + step + tabs.length) % tabs.length;
    onChange(tabs[next]![0]);
    (e.currentTarget.children[next] as HTMLElement).focus();
  };
  return (
    <div
      ref={box}
      role="tablist"
      aria-label={label}
      onKeyDown={move}
      className={`relative mt-4 flex gap-1 overflow-x-auto [scrollbar-width:none] ${tabs.length > 3 ? "max-sm:justify-between" : ""} ${rule}`}
    >
      {tabs.map(([name, count]) => {
        const on = name === value;
        return (
          <button
            key={name}
            type="button"
            role="tab"
            aria-selected={on}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(name)}
            className={`flex h-10 shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap border-b-2 px-2 transition-colors focus-visible:-outline-offset-2 max-lg:h-11 sm:px-3 ${tabs.length > 3 ? "max-sm:px-0 max-sm:text-[max(0.8125rem,13px)]" : ""} ${on ? "border-ink text-white" : "border-transparent text-[#a4a4a2] hover:text-white"}`}
          >
            {name}
            {count ? (
              <span
                className={`tabular-nums ${tabs.length > 3 ? "max-sm:hidden" : ""} ${small}`}
              >
                <Readout value={count} />
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/** The page of one agent or one run: what it is, its state and facts, then its tabs. */
export function Page({
  kind,
  title,
  state,
  facts,
  intro,
  action,
  tabs,
  children,
}: {
  kind: string;
  title: string;
  state: ReactNode;
  facts: ReactNode[];
  intro?: string;
  action?: ReactNode;
  tabs: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="px-4 pb-8 pt-5 lg:px-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <h3
              data-title
              tabIndex={-1}
              className="font-sans text-[1.625rem] font-[650] leading-[2rem] tracking-[-0.01em] text-ink outline-none"
            >
              <span className="sr-only">{kind}: </span>
              {title}
            </h3>
            {state}
          </div>
          <p className={`mt-1 flex flex-wrap gap-x-2 ${small}`}>
            {facts.map((fact, i) => (
              <span key={i}>
                {fact}
                {i < facts.length - 1 && <span aria-hidden="true"> ·</span>}
              </span>
            ))}
          </p>
        </div>
        {action}
      </div>
      {intro && (
        <p className="mt-3 max-w-[44rem] leading-[1.5] text-[#c4c4c2]">
          {intro}
        </p>
      )}
      {tabs}
      {children}
    </div>
  );
}

export function Facts({ rows }: { rows: [name: string, value: ReactNode][] }) {
  return (
    <dl>
      {rows.map(([name, value]) => (
        <div
          key={name}
          className={`grid grid-cols-[8rem_minmax(0,1fr)] gap-x-3 py-2 leading-[1.45] ${rule}`}
        >
          <dt className={small}>{name}</dt>
          <dd className="min-w-0 text-[#c4c4c2] [overflow-wrap:anywhere]">
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function Part({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="mt-6">
      <div className="mb-1 flex min-h-8 items-center justify-between gap-3">
        <h4 className="font-ui font-medium text-[#ededeb]">{title}</h4>
        {action}
      </div>
      {children}
    </section>
  );
}

/** Runs under Run, Project, Type, Status, Outcome, Duration and Started, as in the dashboard. */
const RUNS = "lg:grid-cols-[minmax(0,1fr)_8em_4em_7.5em_8.5em_4.5em_5.5em]";
export const RunColumns = () => (
  <Columns
    cols={`${RUNS} [&>:nth-child(n+6)]:text-right`}
    names={[
      "Run",
      "Project",
      "Type",
      "Status",
      "Outcome",
      "Duration",
      "Started",
    ]}
  />
);

export function RunLine({
  run: r,
  app,
  time,
}: {
  run: Run;
  app: ConsoleState;
  time: string;
}) {
  const running = app.running(r);
  return (
    <button
      type="button"
      data-row={r.id}
      onClick={() => app.go(`runs/${r.id}`)}
      className={`mx-4 grid w-[calc(100%-2rem)] cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-3 text-left transition-colors duration-100 hover:bg-white/[0.035] focus-visible:-outline-offset-2 active:bg-white/[0.07] lg:mx-6 lg:h-10 lg:w-[calc(100%-3rem)] lg:whitespace-nowrap lg:py-0 ${rule} ${RUNS} ${small}`}
    >
      <span className="truncate font-medium text-[#ededeb]">
        {r.tested}
        {r.pr && <span className={`font-normal ${small}`}> {r.pr}</span>}
      </span>
      <span className="truncate max-lg:col-start-1 max-lg:row-start-2">
        {r.project}
      </span>
      <span className="max-lg:col-start-2 max-lg:row-start-2 max-lg:text-right">
        {typeOf(r)}
      </span>
      <span className="max-lg:col-start-1 max-lg:row-start-3">
        <State look={lookOf(r, running)} />
      </span>
      <span
        className={`max-lg:col-start-1 max-lg:row-start-4 ${running ? "max-lg:hidden" : ""} ${r.findings.length || r.stopped ? "text-[#ededeb]" : ""}`}
      >
        {resultOf(r, running)}
      </span>
      <span className="text-right tabular-nums max-lg:col-start-2 max-lg:row-start-3">
        {running ? "—" : `${r.minutes} min`}
      </span>
      <span className="text-right tabular-nums max-lg:col-start-2 max-lg:row-start-1">
        {time}
      </span>
    </button>
  );
}
