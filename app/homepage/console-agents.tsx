"use client";

import { agents } from "./content/demo.ts";
import { limits } from "./content/settings.ts";
import type { Agent, Run } from "./content/types.ts";
import { Detail, Facts, Part } from "./console-details.tsx";
import {
  Button,
  Group,
  outcome,
  pending,
  RunMark,
  type ConsoleState,
} from "./console-parts.tsx";
import { List, NumberField, Row } from "./console-rows.tsx";
import { Icon } from "./icons.tsx";

/* Agents. Fetched when they are opened. */

const small = "text-[#858585]";

type State = "review" | "running" | "passing" | "none";
const LOOK: Record<State, string> = {
  review: "Findings to review",
  running: "In progress",
  passing: "Passing",
  none: "No result yet",
};

/** An agent has findings to review until the last one is settled, also when a later run finds nothing. */
function read(agent: Agent, app: ConsoleState) {
  const runs = app.runs.filter((r) => r.agent === agent.id);
  const waiting = (r: Run) =>
    r.findings
      .map((id) => app.findings.find((f) => f.id === id))
      .find((f) => f && pending(f.status));
  const open = runs.find(waiting);
  const last = runs[0] && app.running(runs[0]) ? runs[0] : (open ?? runs[0]);
  const state: State = !last
    ? "none"
    : app.running(last)
      ? "running"
      : open
        ? "review"
        : "passing";
  // A run keeps what it found. The agent names only what is still open.
  const text = !last
    ? agent.repo
    : state === "review"
      ? waiting(last)!.title
      : state === "passing" && last.findings.length
        ? "No open bugs"
        : outcome(last, app.findings, state === "running").text;
  return { agent, runs, last, state, text };
}

function StateMark({ state }: { state: State }) {
  if (state === "running")
    return (
      <span
        aria-hidden="true"
        className="spin size-[0.9375rem] shrink-0 rounded-full border-[0.125rem] border-[#2c2c2c] border-t-[#c4c4c2]"
      />
    );
  return (
    <Icon
      name={
        state === "review" ? "bug" : state === "passing" ? "check" : "minus"
      }
      className={`size-[1.0625rem] shrink-0 ${state === "review" ? "text-danger" : state === "passing" ? "text-success" : "text-[#858585]"}`}
      stroke={state === "passing" ? 2 : undefined}
    />
  );
}

export function AgentsView({
  app,
  only,
}: {
  app: ConsoleState;
  only: string | null;
}) {
  const all = agents
    .filter((a) => !only || a.project === only)
    .map((a) => read(a, app));
  return (["review", "running", "passing", "none"] as const).map((state) => {
    const some = all.filter((x) => x.state === state);
    if (!some.length) return null;
    return (
      <Group key={state} title={LOOK[state]} count={some.length}>
        {some.map(({ agent, last, text }) => (
          <button
            key={agent.id}
            type="button"
            data-row={agent.id}
            onClick={() => app.go(`agents/${agent.id}`)}
            className="grid w-full cursor-pointer grid-cols-[1.35em_minmax(0,1fr)_auto] items-center gap-x-[0.75em] border-b border-white/[0.045] px-4 py-[0.625rem] text-left transition-colors duration-100 hover:bg-white/[0.045] focus-visible:-outline-offset-2 active:bg-white/[0.07] lg:h-[2.75rem] lg:grid-cols-[1.35em_9em_minmax(0,1fr)_11em_3em] lg:py-0"
          >
            <StateMark state={state} />
            <span className="font-medium text-[#f2f2f0]">{agent.name}</span>
            <span
              className={`max-lg:col-start-2 max-lg:col-end-4 max-lg:row-start-2 lg:truncate ${state === "review" ? "text-[#e6e6e4]" : small}`}
            >
              {text}
            </span>
            <span className={`max-lg:hidden ${small}`}>
              {agent.schedule ?? agent.project}
            </span>
            <span
              className={`text-right tabular-nums max-lg:col-start-3 max-lg:row-start-1 ${small}`}
            >
              {last?.when}
            </span>
          </button>
        ))}
      </Group>
    );
  });
}

export function AgentView({ id, app }: { id: string; app: ConsoleState }) {
  const { agent, runs, state } = read(
    agents.find((a) => a.id === id) as Agent,
    app,
  );
  // the first part it has not been to yet
  const next = agent.route.find(
    ({ part }) => !runs.some((r) => r.title === part),
  );
  return (
    <Detail
      id="Agent"
      title={agent.name}
      actions={
        // the one agent without a run yet
        (state === "none" || runs[0]?.starts) && (
          <Button
            strong
            disabled={state === "running"}
            onClick={() => app.start()}
          >
            {state === "running" ? "Running" : "Run agent"}
          </Button>
        )
      }
      side={
        <Facts
          rows={[
            [
              "Status",
              <span key="s" className="flex items-center gap-2">
                <StateMark state={state} />
                {LOOK[state]}
              </span>,
            ],
            ["Repository", agent.repo],
            ["Branch", agent.branch],
            ["Schedule", agent.schedule ?? "None"],
          ]}
        />
      }
    >
      <Part title="Chosen by Lux from the code">
        <ol className="border-y border-white/[0.06]">
          {agent.route.map(({ part, why, read }, i) => (
            <li
              key={part}
              className={`grid gap-x-3 py-[0.5625rem] leading-[1.45] sm:grid-cols-[7rem_minmax(0,1fr)_auto] ${i ? "border-t border-white/[0.05]" : ""}`}
            >
              <span className="font-medium text-[#ededeb]">{part}</span>
              <span className="text-[#c4c4c2]">
                {why} <code className="font-mono text-[#a4a4a2]">{read}</code>
              </span>
              {part === next?.part && <span className={small}>Next</span>}
            </li>
          ))}
        </ol>
      </Part>
      <Part title="Limits for each run">
        <List>
          {limits.map((l) => (
            <Row key={l.id} name={l.name} does={l.does}>
              <NumberField
                label={`${l.name.toLowerCase()} limit`}
                value={app.values[`${id}.${l.id}`] ?? l.value}
                min={l.min}
                max={l.max}
                step={l.step}
                unit={l.unit}
                onChange={(v) => app.setValue(`${id}.${l.id}`, v)}
              />
            </Row>
          ))}
        </List>
      </Part>
      <Part title="Runs">
        {runs.length ? (
          <ul className="border-y border-white/[0.06]">
            {runs.map((r, i) => (
              <li
                key={r.id}
                className={i ? "border-t border-white/[0.05]" : ""}
              >
                <button
                  type="button"
                  data-row={r.id}
                  onClick={() => app.go(`runs/${r.id}`)}
                  className="grid w-full cursor-pointer grid-cols-[1.35em_minmax(0,1fr)_auto] items-center gap-x-3 py-[0.5625rem] text-left transition-colors duration-100 hover:bg-white/[0.035] focus-visible:-outline-offset-2 active:bg-white/[0.06]"
                >
                  <RunMark run={r} running={app.running(r)} />
                  <span className="font-medium text-[#ededeb]">
                    {outcome(r, app.findings, app.running(r)).text}
                  </span>
                  <span className={small}>{r.when}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[#a4a4a2]">No runs yet.</p>
        )}
      </Part>
    </Detail>
  );
}
