"use client";

import { useState, type ReactNode } from "react";
import { FixActions } from "./console-decision.tsx";
import { actions, Jump, title } from "./console-finding.tsx";
import {
  Author,
  Counts,
  FixMark,
  fixName,
  RunMark,
  sum,
  type ConsoleState,
} from "./console-parts.tsx";
import {
  Columns,
  PageHead,
  Part,
  resultOf,
  rule,
  small,
  Tabs,
} from "./console-table.tsx";
import type { Fixed } from "./content/types.ts";
import { Icon } from "./icons.tsx";

/* Reviews: tests of pull requests, draft fixes, and the page of one fix. */

export type ReviewTab = "Tests" | "Fixes";

const COLS = "lg:grid-cols-[minmax(0,1fr)_9em_9em_9.5em_4em]";
const ROW = `mx-4 grid w-[calc(100%-2rem)] cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-3 text-left transition-colors duration-100 hover:bg-white/[0.035] focus-visible:-outline-offset-2 active:bg-white/[0.07] lg:mx-6 lg:h-11 lg:w-[calc(100%-3rem)] lg:whitespace-nowrap lg:py-0 ${rule} ${COLS} ${small}`;

function Line({
  id,
  mark,
  name,
  pr,
  repo,
  facts,
  state,
  age,
  open,
}: {
  id: string;
  mark: ReactNode;
  name: string;
  pr: string;
  repo?: string;
  facts: ReactNode;
  state: ReactNode;
  age: string;
  open: () => void;
}) {
  return (
    <button type="button" data-row={id} onClick={open} className={ROW}>
      <span className="flex min-w-0 items-start gap-2 lg:items-center">
        <span className="flex h-[1.45em] items-center">{mark}</span>
        <span className="min-w-0 font-medium text-[#ededeb] lg:truncate">
          {name} <span className={`font-normal ${small}`}>{pr}</span>
        </span>
      </span>
      <span className="truncate max-lg:col-start-1 max-lg:row-start-2">
        {repo}
      </span>
      <span className="max-lg:col-start-2 max-lg:row-start-2 max-lg:text-right">
        {facts}
      </span>
      <span className="text-[#a4a4a2] max-lg:col-start-1 max-lg:row-start-3">
        {state}
      </span>
      <span className="text-right tabular-nums max-lg:col-start-2 max-lg:row-start-1">
        {age}
      </span>
    </button>
  );
}

export function ReviewsView({
  app,
  tab,
  onTab,
}: {
  app: ConsoleState;
  tab: ReviewTab;
  onTab: (tab: ReviewTab) => void;
}) {
  const fixes = app.findings.filter((f): f is Fixed => Boolean(f.fix));
  // a pull request stands where its latest commit does
  const pulls = app.runs.filter(
    (r, i) => r.pr && app.runs.findIndex((x) => x.pr === r.pr) === i,
  );
  const repo = (name: string) =>
    app.projects.find((p) => p.name === name)?.repo;
  return (
    <>
      <PageHead title="Reviews" />
      <div className="px-4 lg:px-6">
        <Tabs
          label="Reviews"
          tabs={[
            ["Tests", pulls.length],
            ["Fixes", fixes.length],
          ]}
          value={tab}
          onChange={onTab}
        />
      </div>
      <Columns
        cols={`${COLS} [&>:last-child]:text-right`}
        names={
          tab === "Fixes"
            ? [
                "Pull request",
                "Repository",
                "Files changed",
                "Status",
                "Opened",
              ]
            : ["Pull request", "Repository", "Duration", "Outcome", "Tested"]
        }
      />
      {tab === "Fixes"
        ? fixes.map((f) => (
            <Line
              key={f.id}
              id={f.id}
              mark={<FixMark state={f.fix.state} />}
              name={f.fix.title}
              pr={f.fix.pr}
              repo={repo(f.project)}
              facts={
                <>
                  {f.fix.files.length} files <Counts {...sum(f)} quiet />
                </>
              }
              state={fixName(f.fix.state)}
              age={f.age}
              open={() => app.go(`reviews/${f.id}`)}
            />
          ))
        : pulls.map((r) => (
            <Line
              key={r.id}
              id={r.id}
              mark={<RunMark run={r} running={app.running(r)} />}
              name={r.title}
              pr={r.pr!}
              repo={repo(r.project)}
              facts={`${r.minutes} min`}
              state={resultOf(r, app.running(r))}
              age={r.when}
              open={() => app.go(`runs/${r.id}`)}
            />
          ))}
    </>
  );
}

const TABS = ["Conversation", "Commits", "Checks", "Files changed"] as const;
type Tab = (typeof TABS)[number];

function Comment({
  name,
  did,
  children,
}: {
  name: string;
  did: string;
  children: ReactNode;
}) {
  return (
    <div className="mt-4 rounded-[0.625rem] border border-white/[0.1]">
      <p className={`flex items-center gap-2 px-4 py-2 text-[#a4a4a2] ${rule}`}>
        <Author name={name} />
        <span>
          <span className="font-medium text-[#ededeb]">{name}</span> {did}
        </span>
      </p>
      <p className="px-4 py-3 leading-[1.5] text-[#c4c4c2]">{children}</p>
    </div>
  );
}

const Good = ({ children }: { children: ReactNode }) => (
  <li className="flex items-center gap-2 py-1 text-[#c4c4c2]">
    <Icon name="check" className="size-4 shrink-0 text-success" stroke={2.2} />
    {children}
  </li>
);

const code =
  "rounded-[0.25rem] bg-white/[0.07] px-1.5 py-0.5 font-mono text-[#c4c4c2]";

/** A fix, as its pull request shows it. */
export function FixPane({
  finding: f,
  app,
  start = "Conversation",
}: {
  finding: Fixed;
  app: ConsoleState;
  /** The tab it opens on. */
  start?: Tab;
}) {
  const [tab, setTab] = useState<Tab>(start);
  const { files, checks, state } = f.fix;
  const counts: Record<Tab, number> = {
    Conversation: 0,
    Commits: 1,
    Checks: checks.length,
    "Files changed": files.length,
  };
  return (
    <article className="flex min-h-full flex-col px-4 pt-5 lg:px-6">
      <h3 data-title tabIndex={-1} className={title}>
        {f.fix.title}{" "}
        <span className="font-normal text-[#858585]">{f.fix.pr}</span>
      </h3>
      <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-[#a4a4a2]">
        <span className="inline-flex items-center gap-[0.4375rem] rounded-full border border-white/[0.1] px-3 py-1 text-[#c4c4c2]">
          <FixMark state={state} />
          {fixName(state)}
        </span>
        <span className="max-sm:hidden">
          {state === "merged"
            ? "Lux merged 1 commit from"
            : "Lux wants to merge 1 commit from"}
        </span>
        <span className="flex items-center gap-2">
          <code className={code}>lux/fix-{f.id.toLowerCase()}</code>
          <Icon name="chevron" className="size-4 text-[#858585]" />
          <span className="sr-only">into</span>
          <code className={code}>main</code>
        </span>
      </p>
      <Tabs
        label="Review sections"
        tabs={TABS.map((t) => [t, counts[t]] as const)}
        value={tab}
        onChange={setTab}
      />
      <div className="flex-1">
        {tab === "Conversation" && (
          <>
            <Comment name="Lux" did="opened this pull request">
              {f.fix.cause}
            </Comment>
            {app.notes[f.id] && (
              <Comment name="You" did="requested changes">
                {app.notes[f.id]}
              </Comment>
            )}
            <div className="sm:grid sm:grid-cols-2 sm:gap-x-6">
              <Part title="Merge status">
                <ul>
                  <Good>All checks passed</Good>
                  <Good>No conflicts with main</Good>
                </ul>
              </Part>
              <Part title="Linked finding">
                <Jump onClick={() => app.go(`findings/${f.id}`)}>
                  {f.title}
                </Jump>
              </Part>
            </div>
          </>
        )}
        {tab === "Commits" && (
          <p
            className={`mt-2 flex items-center gap-2 py-3 text-[#c4c4c2] ${rule}`}
          >
            <Author name="Lux" />
            <span className="font-medium text-[#ededeb]">{f.fix.title}</span>
          </p>
        )}
        {tab === "Checks" && (
          <ul className="mt-2">
            {checks.map((c) => (
              <li
                key={c.text}
                className={`grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 py-[0.625rem] ${rule}`}
              >
                <span className="text-[#c4c4c2]">{c.text}</span>
                <span className={small}>{c.was}</span>
                <span className="flex min-w-[6rem] items-center justify-end gap-[0.375rem] text-right font-medium text-[#ededeb]">
                  {c.now}
                  <Icon
                    name="check"
                    className="size-4 shrink-0 text-success"
                    stroke={2.2}
                  />
                </span>
              </li>
            ))}
          </ul>
        )}
        {tab === "Files changed" &&
          (app.Diffs ? (
            <app.Diffs finding={f} />
          ) : (
            // the place of the button that shows the code on small screens
            <div className="mt-3 h-11 lg:hidden" />
          ))}
      </div>
      <div className={actions}>
        {app.notice && <div className="mb-2 lg:hidden">{app.notice}</div>}
        <FixActions finding={f} app={app} />
      </div>
    </article>
  );
}
