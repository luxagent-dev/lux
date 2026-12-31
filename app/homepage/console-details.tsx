"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  AlertCircleIcon,
  InfoIcon,
  MinusCircleIcon,
  WarningIcon,
} from "../../web/icons.tsx";
import { levelOf } from "./severity-level.ts";
import { agents, consoleDemo } from "./content/demo.ts";
import { TYPES } from "../../web/search-types.ts";
import { matches } from "../../web/search-match.ts";
import { InboxRow, highlight } from "./console-inbox.tsx";
import { Filter, Chips } from "./console-filter.tsx";
import { Segmented } from "./segmented.tsx";
import type { Finding, Run } from "./content/types.ts";
import { RUN_COST_LIMIT, settingsPages } from "./content/settings.ts";
import { Log, RunMark, type ConsoleState } from "./console-parts.tsx";
import { Jump } from "./console-finding.tsx";
import {
  Facts,
  lookOf,
  Page,
  PageHead,
  Part,
  resultOf,
  rule,
  RunColumns,
  RunLine,
  State,
  Tabs,
  typeOf,
} from "./console-table.tsx";
export { outcomeOf, typeOf } from "./console-table.tsx";
export { FixPane, ReviewsView } from "./console-review.tsx";
import { Icon, type IconName } from "./icons.tsx";

/* The console's inner screens. Fetched the first time someone reaches for the console. */

/** Runs by day, under the same columns on every day. */
export function RunsView({
  app,
  days,
  empty,
  tools,
}: {
  app: ConsoleState;
  days: [day: string, runs: { run: Run; time: string }[]][];
  empty: ReactNode;
  /** Search, project and filters. */
  tools: ReactNode;
}) {
  return (
    <>
      <PageHead title="Runs">{tools}</PageHead>
      {days.length ? (
        <>
          <RunColumns />
          {days.map(([day, runs]) => (
            <section key={day}>
              <h4
                className={`mx-4 flex h-10 items-end pb-2 font-ui font-medium text-[#ededeb] lg:mx-6 ${rule}`}
              >
                {day}
              </h4>
              {runs.map(({ run, time }) => (
                <RunLine key={run.id} run={run} app={app} time={time} />
              ))}
            </section>
          ))}
        </>
      ) : (
        empty
      )}
    </>
  );
}

/** On a run, severity has the icon of the dashboard. */
const LEVELS = {
  critical: { Mark: AlertCircleIcon, look: "text-danger" },
  high: { Mark: WarningIcon, look: "text-warning" },
  medium: { Mark: InfoIcon, look: "text-[#a4a4a2]" },
  low: { Mark: MinusCircleIcon, look: "text-[#a4a4a2]" },
};
function RunSeverity({ of }: { of: Finding["severity"] }) {
  const { Mark, look } = LEVELS[levelOf(of)];
  return (
    <span className="flex items-center gap-2 text-[#a4a4a2]">
      <Mark className={`size-[1.0625rem] ${look}`} />
      {of}
    </span>
  );
}

const RUN_TABS = ["Findings", "Activity", "Details"] as const;

export function RunView({ run: r, app }: { run: Run; app: ConsoleState }) {
  const running = app.running(r);
  const [tab, setTab] = useState<(typeof RUN_TABS)[number]>(
    running ? "Activity" : "Findings",
  );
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
    <Page
      kind="Run"
      title={r.title}
      state={<State look={lookOf(r, running)} />}
      facts={[
        app.projects.find((p) => p.name === r.project)?.repo ?? r.project,
        ...(r.pr ? [r.pr] : []),
        app.started(r),
        ...(running ? [] : [`${r.minutes} min`, `Estimated cost ${r.cost}`]),
      ]}
      intro={r.change}
      tabs={
        <Tabs
          label={r.title}
          tabs={RUN_TABS.map(
            (t) => [t, t === "Findings" ? found.length : 0] as const,
          )}
          value={tab}
          onChange={setTab}
        />
      }
    >
      {tab === "Findings" && (
        <>
          {!listed.length && (
            <h4 className="mt-6 font-ui font-medium text-[#ededeb]">
              {running ? "Looking for bugs" : resultOf(r, false)}
            </h4>
          )}
          {r.stopped && (
            <p className="mt-2 max-w-[44rem] leading-[1.5] text-[#c4c4c2]">
              {r.stopped}
            </p>
          )}
          {listed.length > 0 && (
            <ul className="mt-2" aria-label="Findings">
              {listed.map((f) => (
                <li key={f.id}>
                  <button
                    type="button"
                    data-row={f.id}
                    onClick={() => app.go(`findings/${f.id}`)}
                    className={`grid w-full cursor-pointer gap-1 py-3 text-left leading-[1.45] transition-colors duration-100 hover:bg-white/[0.035] focus-visible:-outline-offset-2 ${rule}`}
                  >
                    <span className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                      <span className="font-medium text-[#ededeb]">
                        {f.title}
                      </span>
                      {checked && (
                        <span className="flex items-center gap-2 text-[#a4a4a2]">
                          <Icon
                            name="check"
                            className="size-[1.0625rem] text-success"
                          />
                          Fix verified
                        </span>
                      )}
                    </span>
                    <RunSeverity of={f.severity} />
                    <span className="max-w-[44rem] text-[#a4a4a2]">
                      {f.impact}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {!running && flows.length > 0 && (
            <Part title="Tests">
              <ul>
                {flows.map((x) => (
                  <li
                    key={x.flow}
                    className={`flex items-start gap-3 py-[0.625rem] leading-[1.45] ${rule}`}
                  >
                    <Icon
                      name={x.mark}
                      className={`mt-[0.125rem] size-4 shrink-0 ${x.mark === "check" ? "text-success" : x.mark === "bug" ? "text-danger" : "text-[#858585]"}`}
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
        </>
      )}
      {tab === "Activity" && (
        <div className="mt-4">
          <Log
            rows={running ? r.timeline.slice(0, 2) : r.timeline}
            go={app.go}
            findings={found}
          />
        </div>
      )}
      {tab === "Details" && (
        <div className="mt-2 max-w-[44rem]">
          <Facts
            rows={[
              ["Project", r.project],
              ["Type", typeOf(r)],
              ...((r.pr
                ? [
                    [
                      "Pull request",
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
                      <Jump
                        key="a"
                        onClick={() => app.go(`agents/${agent?.id}`)}
                      >
                        {agent?.name}
                      </Jump>,
                    ],
                  ]) as [string, ReactNode][]),
              [
                "Cost limit",
                `$${(app.values[`${r.agent}.cost`] ?? RUN_COST_LIMIT).toFixed(2)}`,
              ],
              ...(running
                ? []
                : ([["Actions", `${r.actions}`]] as [string, ReactNode][])),
            ]}
          />
        </div>
      )}
    </Page>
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
