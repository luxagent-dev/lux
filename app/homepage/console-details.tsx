"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { FindingStateMark } from "../../web/finding-state-mark.tsx";
import { SeverityMark } from "../../web/severity-mark.tsx";
import { levelOf } from "./severity-level.ts";
import { agents, consoleDemo } from "./content/demo.ts";
import { TYPES } from "../../web/search-types.ts";
import { matches } from "../../web/search-match.ts";
import { InboxRow, highlight } from "./console-inbox.tsx";
import { Filter, Chips } from "./console-filter.tsx";
import { Segmented } from "./segmented.tsx";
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

export type Search = {
  query: string;
  type: (typeof TYPES)[number][0];
  projects: string[];
};

export function SearchPage({
  app,
  search,
  change,
  openProject,
  read,
}: {
  app: ConsoleState;
  search: Search;
  change: (s: Search) => void;
  openProject: (project: string) => void;
  read: string[];
}) {
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => field.current?.focus({ preventScroll: true }), []);
  const { query, type, projects } = search;
  const q = query.trim();
  const toggle = (project: string) =>
    change({
      ...search,
      projects: projects.includes(project)
        ? projects.filter((p) => p !== project)
        : [...projects, project],
    });
  const groups: { label: string; rows: ReactNode[] }[] = [];
  const show = (kind: Search["type"], project: string) =>
    q &&
    (type === "all" || type === kind) &&
    (!projects.length || projects.includes(project));
  const hits = app.findings.filter(
    (f) =>
      show("finding", f.project) && (matches(f.title, q) || matches(f.page, q)),
  );
  if (hits.length)
    groups.push({
      label: "Findings",
      rows: hits.map((f) => (
        <InboxRow
          key={f.id}
          finding={f}
          query={q}
          unread={!read.includes(f.id)}
          checking={app.waiting.includes(f.id)}
          onPick={() => app.go(`findings/${f.id}`)}
        />
      )),
    });
  function group(
    label: string,
    icon: IconName,
    items: { title: string; note: string; open: () => void; id: string }[],
  ) {
    const found = items.filter(
      (i) => matches(i.title, q) || matches(i.note, q),
    );
    if (!found.length) return;
    groups.push({
      label,
      rows: found.map(({ title, note, open, id }) => (
        <li key={id}>
          <button
            type="button"
            data-row={id}
            onClick={open}
            className="flex w-full cursor-pointer items-start gap-2 border-b border-white/[0.05] px-6 py-3 text-left hover:bg-white/[0.035] focus-visible:-outline-offset-2"
          >
            <Icon
              name={icon}
              className="mt-0.5 size-[1.0625rem] shrink-0 text-[#858585]"
            />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {highlight(title, q)}
              <span className="block text-[max(0.75rem,12px)] text-[#858585]">
                {highlight(note, q)}
              </span>
            </span>
          </button>
        </li>
      )),
    });
  }
  if (q) {
    group(
      "Agents",
      "bolt",
      agents
        .filter((a) => show("agent", a.project))
        .map((a) => ({
          ...a,
          title: a.name,
          note: a.repo,
          open: () => app.go(`agents/${a.id}`),
        })),
    );
    group(
      "Runs",
      "clock",
      app.runs
        .filter((r) => show("run", r.project))
        .map((r) => ({
          ...r,
          note: [r.pr ?? r.project, r.id].join(" · "),
          open: () => app.go(`runs/${r.id}`),
        })),
    );
    group(
      "Projects",
      "folder",
      app.projects
        .filter((p) => show("project", p.name))
        .map((p) => ({
          id: p.name,
          title: p.name,
          note: p.repo,
          open: () => openProject(p.name),
        })),
    );
    if (type === "all") {
      group(
        "Fixes",
        "pull",
        app.findings.flatMap((f) =>
          f.fix && show("all", f.project)
            ? [
                {
                  id: f.id,
                  title: f.fix.title,
                  note: f.fix.pr,
                  open: () => app.go(`reviews/${f.id}`),
                },
              ]
            : [],
        ),
      );
      if (!projects.length)
        group(
          "Settings",
          "settings",
          settingsPages.map((p) => ({
            id: p.id,
            title: p.name,
            note: "Settings",
            open: () => app.go(`settings/${p.id}`),
          })),
        );
    }
  }
  return (
    <div
      role="search"
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        const rows = [
          ...(list.current?.querySelectorAll<HTMLElement>("[data-row]") ?? []),
        ];
        if (e.target === field.current && e.key === "Enter") rows[0]?.click();
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        const i = rows.indexOf(e.target as HTMLElement);
        if (i < 0 && e.target !== field.current) return;
        e.preventDefault();
        (e.key === "ArrowUp"
          ? (rows[i - 1] ?? field.current)
          : rows[i + 1]
        )?.focus();
      }}
    >
      <label className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-4 focus-within:border-accent has-[:focus-visible]:border-b-2">
        <Icon
          name="search"
          className="size-[1.0625rem] shrink-0 text-[#a4a4a2]"
        />
        <input
          data-title
          ref={field}
          type="search"
          aria-label={consoleDemo.search}
          placeholder={consoleDemo.search}
          value={query}
          onChange={(e) => change({ ...search, query: e.target.value })}
          className="h-full min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-[#858585] max-lg:text-[16px] [&::-webkit-search-cancel-button]:hidden"
        />
      </label>
      <div className="flex items-center gap-2 py-2 pl-6 pr-2">
        <Segmented
          label="Show"
          options={TYPES}
          value={type}
          onChange={(type) => change({ ...search, type })}
          className="min-w-0 overflow-x-auto max-lg:h-14 max-lg:[&_button]:h-11 [scrollbar-width:none]"
        />
        <Filter
          groups={[
            { name: "Project", options: app.projects.map((p) => p.name) },
          ]}
          picked={projects}
          onPick={toggle}
        />
      </div>
      <Chips picked={projects} onRemove={toggle} />
      <div ref={list} className="console-main min-h-0 lg:overflow-y-auto">
        {groups.map(({ label, rows }) => (
          <section key={label}>
            <h4 className="px-6 py-2 font-ui font-medium text-[#ededeb]">
              {label}
            </h4>
            <ul>{rows}</ul>
          </section>
        ))}
        {q && !groups.length && (
          <p className="px-6 py-4 text-[#a4a4a2]">Nothing matches “{query}”</p>
        )}
      </div>
    </div>
  );
}
