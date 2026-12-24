"use client";

import type { ReactNode } from "react";
import type { Finding, Flow } from "./content/types.ts";
import { flows } from "./content/workspace.ts";
import { Detail, Facts, Part } from "./console-details.tsx";
import { Jump } from "./console-finding.tsx";
import {
  Group,
  pending,
  RunMark,
  type ConsoleState,
} from "./console-parts.tsx";
import { Icon } from "./icons.tsx";

/* Flows. Fetched when they are opened. */

const row =
  "grid w-full cursor-pointer items-center gap-x-[0.75em] border-b border-white/[0.045] px-4 text-left transition-colors duration-100 hover:bg-white/[0.045] focus-visible:-outline-offset-2 active:bg-white/[0.07] max-lg:grid-cols-[1rem_minmax(0,1fr)_auto] max-lg:py-[0.6875rem] lg:h-[2.5rem] lg:whitespace-nowrap";
const small = "text-[#858585]";
const under = `max-lg:col-start-2 max-lg:row-start-2 ${small}`;

type State = "passing" | "failing" | "checking";
const LOOK: Record<State, { name: string; color: string }> = {
  failing: { name: "Failing", color: "text-danger" },
  checking: { name: "Checking", color: "text-[#c4c4c2]" },
  passing: { name: "Passing", color: "text-success" },
};

/**
 * A flow fails until the fix for what breaks it has merged and Lux has been through it again. A
 * dismissed finding stops it from failing, but the run that found it still counts as it was.
 */
function read(flow: Flow, app: ConsoleState) {
  const linked = flow.breaks.map(
    (id) => app.findings.find((f) => f.id === id) as Finding,
  );
  const broken = linked.filter((f) => pending(f.status));
  const merged = app.rechecks.find((x) => flow.breaks.includes(x.id));
  const dismissed = linked.some((f) => f.status === "dismissed");
  const covered = [merged ? `after-${merged.id}` : "", ...flow.runs].flatMap(
    (id) => app.runs.find((r) => r.id === id) ?? [],
  );
  const run = covered[0];
  const state: State = broken.length
    ? "failing"
    : run && app.running(run)
      ? "checking"
      : "passing";
  const earlier = `${flow.history}${merged ? "f" : ""}`;
  const strip =
    state === "checking"
      ? earlier
      : `${earlier}${broken.length || dismissed ? "f" : "p"}`;
  const tests = [
    ...linked
      .filter((f) => f.status === "done")
      .flatMap((f) =>
        f.fix.files
          .filter((x) => x.path.startsWith("tests/"))
          .map((x) => ({ file: x.path, pr: f.fix.pr })),
      ),
    ...flow.tests,
  ];
  return {
    broken,
    run,
    covered,
    merged: linked.find((f) => f.id === merged?.id),
    dismissed,
    state,
    strip: strip.slice(-10),
    tests,
  };
}

function StateMark({ state }: { state: State }) {
  return (
    <span className={`flex shrink-0 ${LOOK[state].color}`}>
      {state === "checking" ? (
        <span
          className="spin size-[0.9375rem] rounded-full border-[0.125rem] border-[#2c2c2c] border-t-[#c4c4c2]"
          aria-hidden="true"
        />
      ) : (
        <Icon
          name={state === "failing" ? "close" : "check"}
          className="size-[1.0625rem]"
          stroke={2}
        />
      )}
      <span className="sr-only">{LOOK[state].name}</span>
    </span>
  );
}

/** The latest results, oldest first. Failures are red only as long as the flow still fails. */
function Strip({ results, failing }: { results: string; failing: boolean }) {
  const failed = Array.from(results).filter((x) => x === "f").length;
  return (
    <span
      className="inline-flex gap-[0.1875rem]"
      role="img"
      aria-label={`Last ${results.length} results, ${failed} failed`}
    >
      {Array.from(results).map((x, i) => (
        <span
          key={i}
          className={`h-[0.875rem] w-[0.1875rem] rounded-full ${x !== "f" ? "bg-[#3d3d3d]" : failing ? "bg-danger" : "bg-[#8a8a8a]"}`}
        />
      ))}
    </span>
  );
}

export function FlowsView({ app }: { app: ConsoleState }) {
  const all = flows.map((flow) => ({ flow, ...read(flow, app) }));
  return (["failing", "checking", "passing"] as const).map((state) => {
    const some = all.filter((x) => x.state === state);
    if (!some.length) return null;
    return (
      <Group key={state} title={LOOK[state].name} count={some.length}>
        {some.map(({ flow, broken, run, strip }) => (
          <button
            key={flow.id}
            type="button"
            data-row={flow.id}
            onClick={() => app.go(`flows/${flow.id}`)}
            className={`${row} lg:grid-cols-[1.35em_minmax(0,1fr)_7em_6em_9em_2.4em]`}
          >
            <StateMark state={state} />
            <span className="font-medium text-[#f2f2f0]">{flow.name}</span>
            <span className={under}>
              {flow.project}
              {broken[0] && (
                <span className="lg:hidden">, broken by {run?.pr}</span>
              )}
            </span>
            <span className="flex max-lg:col-start-3 max-lg:row-start-1 max-lg:justify-end">
              <Strip results={strip} failing={state === "failing"} />
            </span>
            <span className={`max-lg:hidden ${small}`}>
              {broken[0] ? `Broken by ${run?.pr}` : ""}
            </span>
            <span
              className={`text-right tabular-nums max-lg:col-start-3 max-lg:row-start-2 ${small}`}
            >
              {run?.when}
            </span>
          </button>
        ))}
      </Group>
    );
  });
}

export function FlowView({ id, app }: { id: string; app: ConsoleState }) {
  const flow = flows.find((f) => f.id === id) as Flow;
  const { broken, run, covered, merged, dismissed, state, strip, tests } = read(
    flow,
    app,
  );
  return (
    <Detail
      id="Flow"
      title={flow.name}
      intro={
        broken[0]
          ? broken[0].impact
          : state === "checking"
            ? merged
              ? `${merged.fix.pr} has merged. Lux is going through this flow again.`
              : "A run is going through this flow right now."
            : dismissed
              ? "The last run found a problem here, and your team dismissed it."
              : merged
                ? `Every step passed after ${merged.fix.pr} merged.`
                : undefined
      }
      side={
        <Facts
          rows={[
            [
              "Status",
              <span key="s" className="flex items-center gap-2">
                <StateMark state={state} />
                <span aria-hidden="true">{LOOK[state].name}</span>
              </span>,
            ],
            ["Project", flow.project],
            [
              "Results",
              <Strip key="r" results={strip} failing={state === "failing"} />,
            ],
            ...(broken[0]
              ? ([
                  [
                    "Broken by",
                    <Jump key="b" onClick={() => app.go(`runs/${run?.id}`)}>
                      Pull request {run?.pr}
                    </Jump>,
                  ],
                  [
                    "Finding",
                    <Jump
                      key="f"
                      onClick={() => app.go(`inbox/${broken[0]!.id}`)}
                    >
                      {broken[0].title}
                    </Jump>,
                  ],
                ] as [string, ReactNode][])
              : []),
            ["Last run", run?.when === "now" ? "Now" : `${run?.when} ago`],
          ]}
        />
      }
    >
      <Part title="Steps">
        <ol className="border-y border-white/[0.06]">
          {flow.steps.map((s, i) => {
            const bad = broken.length > 0 && i === flow.failsAt;
            const skipped = broken.length > 0 && i > (flow.failsAt ?? 0);
            return (
              <li
                key={s}
                className={`grid grid-cols-[1.5em_minmax(0,1fr)_auto] gap-x-2 py-[0.5625rem] ${i ? "border-t border-white/[0.05]" : ""}`}
              >
                <span className={`tabular-nums ${small}`}>{i + 1}</span>
                <span
                  className={
                    bad ? "font-medium text-[#f0f0ee]" : "text-[#c4c4c2]"
                  }
                >
                  {s}
                </span>
                <span className={bad ? "text-danger" : small}>
                  {bad
                    ? "Failed"
                    : state === "checking"
                      ? "Checking"
                      : skipped
                        ? "Continued"
                        : dismissed && i === flow.failsAt
                          ? "Dismissed"
                          : "Passed"}
                </span>
              </li>
            );
          })}
        </ol>
      </Part>
      <Part title="Recent runs">
        <ul className="border-y border-white/[0.06]">
          {covered.map((r, i) => (
            <li key={r.id} className={i ? "border-t border-white/[0.05]" : ""}>
              <button
                type="button"
                data-row={r.id}
                onClick={() => app.go(`runs/${r.id}`)}
                className="grid w-full cursor-pointer grid-cols-[1.35em_minmax(0,1fr)_auto_2.4em] items-center gap-x-3 py-[0.5625rem] text-left transition-colors duration-100 hover:bg-white/[0.035] focus-visible:-outline-offset-2"
              >
                <RunMark run={r} running={app.running(r)} />
                <span className="font-medium text-[#ededeb]">{r.title}</span>
                <span className={small}>{r.pr}</span>
                <span className={`text-right ${small}`}>{r.when}</span>
              </button>
            </li>
          ))}
        </ul>
      </Part>
      <Part title="Regression tests">
        {tests.length ? (
          <ul className="border-y border-white/[0.06]" data-tests>
            {tests.map((t, i) => (
              <li
                key={t.file}
                className={`flex items-center gap-3 py-[0.5625rem] ${i ? "border-t border-white/[0.05]" : ""}`}
              >
                <Icon
                  name="check"
                  className="size-4 shrink-0 text-success"
                  stroke={2.2}
                />
                <span className="min-w-0 break-words text-[#dcdcda]">
                  {t.file}
                </span>
                <span className={`ml-auto ${small}`}>{t.pr}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[#a4a4a2]">
            {broken[0]
              ? "The test from the draft fix is saved here when it merges."
              : "None yet. The first fix in this flow adds one."}
          </p>
        )}
      </Part>
    </Detail>
  );
}
