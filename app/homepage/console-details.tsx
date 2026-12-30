"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { FindingStateMark } from "../../web/finding-state-mark.tsx";
import { SeverityMark } from "../../web/severity-mark.tsx";
import { levelOf } from "./severity-level.ts";
import { agents, consoleDemo } from "./content/demo.ts";
import type { Finding, Run } from "./content/types.ts";
import { RUN_COST_LIMIT, settingsPages } from "./content/settings.ts";
import { Log, RunMark, stateOf, type ConsoleState } from "./console-parts.tsx";
import { Jump } from "./console-finding.tsx";
import { Icon, type IconName } from "./icons.tsx";

/* The console's inner screens. Fetched the first time someone reaches for the console. */

/** The page of a detail view: the work on the left, its facts on the right. On phones the facts follow the title. */
export function Detail({
  title,
  intro,
  id,
  actions,
  side,
  children,
}: {
  title: string;
  intro?: string;
  id: string;
  actions?: ReactNode;
  side: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] lg:min-h-full lg:grid-cols-[minmax(0,1fr)_16.5rem] lg:grid-rows-[auto_1fr]">
      <div className="min-w-0 px-4 pt-5 lg:px-7 lg:pt-6">
        <h3
          data-title
          tabIndex={-1}
          className="font-sans text-[1.5rem] font-[650] leading-[1.9rem] text-ink outline-none"
        >
          <span className="sr-only">{id}: </span>
          {title}
        </h3>
        {intro && (
          <p className="mt-2 max-w-[40rem] leading-[1.55] text-[#b4b4b2]">
            {intro}
          </p>
        )}
      </div>
      <div className="border-white/[0.06] px-4 max-lg:border-b max-lg:py-5 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:border-l lg:px-5">
        <div className="lg:sticky lg:top-0 lg:pb-5 lg:pt-6">
          {actions && <div className="mb-4 lg:mb-5">{actions}</div>}
          {side}
        </div>
      </div>
      <div className="min-w-0 px-4 pb-8 lg:col-start-1 lg:row-start-2 lg:px-7">
        {children}
      </div>
    </div>
  );
}

export function Facts({ rows }: { rows: [name: string, value: ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[5.25rem_minmax(0,1fr)] gap-x-2 gap-y-[0.5625rem] leading-[1.45]">
      {rows.map(([name, value]) => (
        <div key={name} className="contents">
          <dt className="text-[#858585]">{name}</dt>
          <dd className="min-w-0 text-[#dcdcda]">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Part({
  title,
  note,
  children,
}: {
  title: string;
  note?: string;
  children: ReactNode;
}) {
  return (
    <section className="mt-6">
      <h4 className="mb-[0.625rem] flex items-baseline justify-between gap-3 font-ui font-medium text-[#ededeb]">
        {title}
        {note && <span className="font-normal text-[#858585]">{note}</span>}
      </h4>
      {children}
    </section>
  );
}

export function RunView({ run: r, app }: { run: Run; app: ConsoleState }) {
  const running = app.running(r);
  const found = r.findings.map(
    (id) => app.findings.find((f) => f.id === id) as Finding,
  );
  const checked = app.findings.find((f) => f.id === r.checks);
  const listed = checked ? [checked] : found;
  const agent = agents.find((a) => a.id === r.agent);
  const flows = [
    ...(r.tests ?? []).map(({ flow, works }) => ({
      flow,
      mark: works ? ("check" as const) : ("bug" as const),
      says: works ? "Works" : "Bug",
      note: "",
    })),
    ...(r.notTested ?? []).map(({ flow, reason }) => ({
      flow,
      mark: "minus" as const,
      says: "Not tested",
      note: reason,
    })),
  ];
  return (
    <Detail
      id={r.pr ?? "Run"}
      title={r.title}
      intro={r.change}
      side={
        <Facts
          rows={[
            [
              "Result",
              running
                ? "Running"
                : r.stopped
                  ? "Did not finish"
                  : checked
                    ? "Fixed"
                    : found.length
                      ? `${found.length} ${found.length === 1 ? "bug" : "bugs"}`
                      : "No bugs found",
            ],
            ...((r.pr
              ? [
                  ["Project", r.project],
                  [
                    "Change",
                    <span key="c" className="flex items-center gap-2">
                      <RunMark run={r} running={false} />
                      {r.pr}
                    </span>,
                  ],
                  [
                    "Commit",
                    <code key="b" className="font-mono text-[1em]">
                      {r.commit}
                    </code>,
                  ],
                ]
              : [
                  [
                    "Agent",
                    <Jump key="a" onClick={() => app.go(`agents/${agent?.id}`)}>
                      {agent?.name}
                    </Jump>,
                  ],
                  [
                    "Started",
                    r.kind === "scheduled" ? "On schedule" : "By hand",
                  ],
                ]) as [string, ReactNode][]),
            [
              "Time",
              running ? "Under way" : `${r.minutes} min, ${r.actions} actions`,
            ],
            [
              "Cost",
              running
                ? "Under way"
                : `${r.cost} of $${(app.values[`${r.agent}.cost`] ?? RUN_COST_LIMIT).toFixed(2)}`,
            ],
          ]}
        />
      }
    >
      {r.stopped && (
        <Part title="Why it stopped">
          <p className="max-w-[40rem] leading-[1.55] text-[#c4c4c2]">
            {r.stopped}
          </p>
        </Part>
      )}
      {!running && flows.length > 0 && (
        <Part title="Tests">
          <ul className="border-y border-white/[0.06]">
            {flows.map((x, i) => (
              <li
                key={x.flow}
                className={`flex items-start gap-3 py-[0.5625rem] leading-[1.45] ${i ? "border-t border-white/[0.05]" : ""}`}
              >
                <Icon
                  name={x.mark}
                  className={`mt-[0.125rem] size-4 shrink-0 ${x.mark === "check" ? "text-success" : x.mark === "bug" ? "text-danger" : "text-[#9a9a9a]"}`}
                  stroke={x.mark === "check" ? 2.2 : undefined}
                />
                <span className="font-medium text-[#ededeb]">
                  {x.flow}
                  {x.note && (
                    <span className="block font-normal text-[#a4a4a2]">
                      {x.note}
                    </span>
                  )}
                </span>
                <span
                  className={`ml-auto whitespace-nowrap ${x.mark === "bug" ? "text-danger" : "text-[#858585]"}`}
                >
                  {x.says}
                </span>
              </li>
            ))}
          </ul>
        </Part>
      )}
      <Part title="Timeline">
        <Log
          rows={running ? r.timeline.slice(0, 2) : r.timeline}
          go={app.go}
          findings={found}
        />
      </Part>
      {listed.length > 0 && (
        <Part title={checked ? "Fixed since an earlier commit" : "Findings"}>
          <ul className="border-y border-white/[0.06]">
            {listed.map((f, i) => (
              <li
                key={f.id}
                className={i ? "border-t border-white/[0.05]" : ""}
              >
                <button
                  type="button"
                  data-row={f.id}
                  onClick={() => app.go(`findings/${f.id}`)}
                  className="grid w-full cursor-pointer grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-3 py-[0.5625rem] text-left transition-colors duration-100 hover:bg-white/[0.035] focus-visible:-outline-offset-2"
                >
                  <FindingStateMark
                    state={stateOf(f.status, app.waiting.includes(f.id))}
                  />
                  <span className="font-medium text-[#ededeb]">{f.title}</span>
                  <SeverityMark level={levelOf(f.severity)} />
                </button>
              </li>
            ))}
          </ul>
        </Part>
      )}
    </Detail>
  );
}

/** Search across findings, agents, fixes, runs and settings. */
export function Palette({
  app,
  onClose,
}: {
  app: ConsoleState;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => input.current?.focus({ preventScroll: true }), []);

  type Hit = {
    key: string;
    icon: IconName;
    title: string;
    note: string;
    to: string;
  };
  const all: Hit[] = [
    ...app.findings.map((f) => ({
      key: `f${f.id}`,
      icon: "bug" as const,
      title: f.title,
      note: `Finding, ${f.page}`,
      to: `findings/${f.id}`,
    })),
    ...agents.map((a) => ({
      key: `a${a.id}`,
      icon: "bolt" as const,
      title: a.name,
      note: `Agent, ${a.repo}`,
      to: `agents/${a.id}`,
    })),
    ...app.findings.flatMap((f) =>
      f.fix
        ? {
            key: `p${f.id}`,
            icon: "pull" as const,
            title: f.fix.title,
            note: `Fix ${f.fix.pr}`,
            to: `reviews/${f.id}`,
          }
        : [],
    ),
    ...app.runs.map((r) => ({
      key: r.id,
      icon: "clock" as const,
      title: r.title,
      note: r.pr ? `Run ${r.pr}` : "Run",
      to: `runs/${r.id}`,
    })),
    ...settingsPages.map((p) => ({
      key: p.id,
      icon: p.icon,
      title: p.name,
      note: "Settings",
      to: `settings/${p.id}`,
    })),
  ];
  const q = query.trim().toLowerCase();
  const hits = q
    ? all.filter((h) => `${h.title} ${h.note}`.toLowerCase().includes(q))
    : all.slice(0, 5);
  const pick = Math.min(at, hits.length - 1);

  const move = (by: number) => {
    const next = Math.max(0, Math.min(hits.length - 1, pick + by));
    setAt(next);
    const row = list.current?.children[next] as HTMLElement | undefined;
    const box = list.current;
    if (!row || !box) return;
    if (row.offsetTop < box.scrollTop) box.scrollTop = row.offsetTop;
    if (row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight)
      box.scrollTop = row.offsetTop + row.offsetHeight - box.clientHeight;
  };

  return (
    <div
      role="dialog"
      aria-label="Search"
      className="absolute inset-0 z-20 flex justify-center bg-black/60 px-3 pt-[4.5rem]"
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="pop h-fit w-full max-w-[36rem] overflow-hidden rounded-[0.75rem] border border-white/[0.12] bg-[#141414] shadow-[0_1.5rem_4rem_rgb(0_0_0/0.6)]">
        <label className="flex h-12 items-center gap-3 border-b border-white/[0.07] px-4">
          <Icon name="search" className="size-4 shrink-0 text-[#8a8a8a]" />
          <input
            ref={input}
            value={query}
            role="combobox"
            aria-expanded="true"
            aria-controls="console-hits"
            aria-activedescendant={
              hits[pick] ? `hit-${hits[pick].key}` : undefined
            }
            aria-label={consoleDemo.search}
            placeholder={consoleDemo.search}
            onChange={(e) => {
              setQuery(e.target.value);
              setAt(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                move(e.key === "ArrowDown" ? 1 : -1);
              }
              if (e.key === "Enter" && hits[pick]) app.go(hits[pick].to);
              if (e.key === "Tab") {
                e.preventDefault();
                onClose();
              }
            }}
            className="h-full min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-[#7c7c7c] max-lg:text-[16px]"
          />
        </label>
        <ul
          ref={list}
          id="console-hits"
          role="listbox"
          aria-label="Results"
          className="relative max-h-[20rem] overflow-y-auto p-[0.375rem]"
        >
          {hits.map((h, i) => (
            <li
              key={h.key}
              id={`hit-${h.key}`}
              role="option"
              aria-selected={i === pick}
              onPointerMove={() => setAt(i)}
              onClick={() => app.go(h.to)}
              className={`flex min-h-[2.375rem] cursor-pointer items-center gap-3 rounded-[0.4375rem] px-[0.625rem] ${i === pick ? "bg-white/[0.07]" : ""}`}
            >
              <Icon name={h.icon} className="size-4 shrink-0 text-[#8a8a8a]" />
              <span className="min-w-0 flex-1 truncate text-[#ededeb]">
                {h.title}
              </span>
              <span className="shrink-0 text-[#8a8a8a]">{h.note}</span>
            </li>
          ))}
          {!hits.length && (
            <li className="px-3 py-4 text-[#8a8a8a]">
              Nothing matches “{query}”
            </li>
          )}
        </ul>
      </div>
    </div>
  );
}
