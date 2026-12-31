"use client";

import { useState } from "react";
import { SeverityMark } from "../../web/severity-mark.tsx";
import { agents } from "./content/demo.ts";
import { limits } from "./content/settings.ts";
import type { Agent, Finding } from "./content/types.ts";
import { Button, pending, type ConsoleState } from "./console-parts.tsx";
import { List, NumberField, Row } from "./console-rows.tsx";
import {
  Columns,
  Facts,
  lookOf,
  Page,
  PageHead,
  Part,
  resultOf,
  rule,
  small,
  State,
  Tabs,
} from "./console-table.tsx";
import { levelOf } from "./severity-level.ts";

/* Agents. Fetched when they are opened. */

const triggerOf = (a: Agent) =>
  a.schedule ?? (a.onDeployment ? "On deployment" : "Manual");

function read(agent: Agent, app: ConsoleState) {
  const runs = app.runs.filter((r) => r.agent === agent.id);
  const last = runs[0];
  const running = Boolean(last && app.running(last));
  const findings = runs
    .flatMap((r) => r.findings)
    .map((id) => app.findings.find((f) => f.id === id) as Finding);
  // findings stay to review until the last one is settled, also when a later run finds nothing
  const count = (ids: string[]) =>
    ids.filter((id) => pending(findings.find((f) => f.id === id)!.status))
      .length;
  const review = runs.find((r) => count(r.findings));
  const open = review ? count(review.findings) : 0;
  const result = !last
    ? "Not run yet"
    : running
      ? "—"
      : open
        ? `${open} ${open === 1 ? "finding" : "findings"}`
        : "No findings";
  return { agent, runs, review, running, findings, open, result };
}

/** Every day at 2:00 AM is the one schedule here. */
function nextRun(agent: Agent, now: number) {
  if (agent.onDeployment) return "On deployment";
  if (!agent.schedule) return "—";
  const next = new Date(now);
  next.setHours(2, 0, 0, 0);
  if (next.getTime() <= now) next.setDate(next.getDate() + 1);
  return next.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

const COLS =
  "lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_6.5em_minmax(0,1.5fr)_7em_9em_5em]";

export function AgentsView({
  app,
  only,
}: {
  app: ConsoleState;
  only: string | null;
}) {
  return (
    <>
      <PageHead title="Agents" />
      <Columns
        cols={COLS}
        names={[
          "Agent",
          "Repository",
          "Status",
          "Trigger",
          "Last run",
          "Next run",
        ]}
      />
      <ul>
        {agents
          .filter((a) => !only || a.project === only)
          .map((a) => read(a, app))
          .map(({ agent, review, running, open, result }) => (
            <li
              key={agent.id}
              className={`relative mx-4 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-3 transition-colors duration-100 hover:bg-white/[0.035] lg:mx-6 lg:h-[3.25rem] lg:py-0 ${rule} ${COLS} ${small}`}
            >
              <button
                type="button"
                data-row={agent.id}
                onClick={() => app.go(`agents/${agent.id}`)}
                className="cursor-pointer truncate text-left font-medium text-[#ededeb] after:absolute after:inset-0"
              >
                {agent.name}
              </button>
              <span className="truncate max-lg:col-start-1 max-lg:row-start-2">
                {agent.repo}
              </span>
              <span className="max-lg:col-start-1 max-lg:row-start-3">
                <State
                  look={running ? "running" : "done"}
                  name={running ? undefined : "Active"}
                />
              </span>
              <span className="text-[#a4a4a2] max-lg:col-start-1 max-lg:row-start-4 lg:truncate">
                {triggerOf(agent)}
              </span>
              <span
                className={`max-lg:col-start-2 max-lg:row-start-3 max-lg:text-right ${open && !running ? "text-warning" : "text-[#a4a4a2]"}`}
              >
                {result}
              </span>
              <span className="tabular-nums max-lg:col-start-2 max-lg:row-start-4 max-lg:text-right">
                {nextRun(agent, app.now)}
              </span>
              <span className="z-[1] flex justify-end max-lg:col-start-2 max-lg:row-span-2 max-lg:row-start-1">
                {review && !running && (
                  <Button onClick={() => app.go(`runs/${review.id}`)}>
                    Review<span className="sr-only"> {agent.name}</span>
                  </Button>
                )}
              </span>
            </li>
          ))}
      </ul>
    </>
  );
}

const TABS = ["Overview", "Findings", "Runs", "Settings"] as const;

export function AgentView({ id, app }: { id: string; app: ConsoleState }) {
  const { agent, runs, running, findings } = read(
    agents.find((a) => a.id === id) as Agent,
    app,
  );
  const [tab, setTab] = useState<(typeof TABS)[number]>("Overview");
  const overview = tab === "Overview";
  const limit = (key: string) =>
    app.values[`${id}.${key}`] ?? limits.find((l) => l.id === key)!.value;
  // the first part it has not been to yet
  const next = agent.route.find(
    ({ part }) => !runs.some((r) => r.title === part),
  );
  const all = (to: (typeof TABS)[number], count: number) =>
    overview &&
    count > 3 && (
      <button
        type="button"
        onClick={() => setTab(to)}
        className="cursor-pointer rounded-[0.25rem] text-[#a4a4a2] transition-colors hover:text-white max-lg:h-11"
      >
        View all<span className="sr-only"> {to.toLowerCase()}</span>
      </button>
    );
  const listed = findings.filter((f) => !overview || pending(f.status));

  const found = (overview || tab === "Findings") && (
    <Part
      title={overview ? "Latest findings" : "Findings"}
      action={all("Findings", findings.length)}
    >
      {listed.length ? (
        <ul>
          {listed.slice(0, overview ? 3 : undefined).map((f) => (
            <li key={f.id}>
              <button
                type="button"
                data-row={f.id}
                onClick={() => app.go(`findings/${f.id}`)}
                className={`flex w-full cursor-pointer items-center justify-between gap-4 py-[0.625rem] text-left transition-colors duration-100 hover:bg-white/[0.035] focus-visible:-outline-offset-2 max-lg:min-h-11 ${rule}`}
              >
                <span className="font-medium text-[#ededeb]">{f.title}</span>
                <SeverityMark level={levelOf(f.severity)} />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className={small}>No open findings.</p>
      )}
    </Part>
  );
  const went = (overview || tab === "Runs") && (
    <Part
      title={overview ? "Recent runs" : "Runs"}
      action={all("Runs", runs.length)}
    >
      <ul>
        {runs.slice(0, overview ? 3 : undefined).map((r) => (
          <li key={r.id}>
            <button
              type="button"
              data-row={r.id}
              onClick={() => app.go(`runs/${r.id}`)}
              className={`grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-[0.625rem] text-left transition-colors duration-100 hover:bg-white/[0.035] focus-visible:-outline-offset-2 sm:grid-cols-[minmax(0,1fr)_10em_4.5em_7.5em] ${rule} ${small}`}
            >
              <span className="font-medium text-[#ededeb]">
                {app.running(r) ? "Looking for bugs" : resultOf(r, false)}
                <span className={`block font-normal ${small}`}>{r.tested}</span>
              </span>
              <span className="tabular-nums max-sm:col-start-1 max-sm:row-start-2">
                {app.started(r)}
              </span>
              <span className="tabular-nums max-sm:hidden">
                {app.running(r) ? "—" : `${r.minutes} min`}
              </span>
              <span className="max-sm:col-start-2 max-sm:row-start-1">
                <State look={lookOf(r, app.running(r))} />
              </span>
            </button>
          </li>
        ))}
      </ul>
    </Part>
  );
  const setup = (
    <>
      <Part title="Configuration">
        <Facts
          rows={[
            ["Repository", agent.repo],
            ["Cost limit", `$${limit("cost").toFixed(2)}`],
            ["Branch", agent.branch],
            ["Stops at", `Up to ${limit("findings")} findings`],
            ["Time limit", `${limit("minutes")} min`],
          ]}
        />
      </Part>
      <Part title="When it runs">
        <Facts
          rows={[
            ["Schedule", agent.schedule ?? "Manual"],
            ["After deployment", agent.onDeployment ? agent.repo : "Off"],
          ]}
        />
      </Part>
    </>
  );

  return (
    <Page
      kind="Agent"
      title={agent.name}
      state={
        <State
          look={running ? "running" : "done"}
          name={running ? undefined : "Active"}
        />
      }
      facts={[agent.repo, triggerOf(agent)]}
      action={
        // the one agent with a run to start
        app.runnable === agent.id && (
          <Button strong disabled={running} onClick={app.start}>
            {running ? "Running" : "Run now"}
          </Button>
        )
      }
      tabs={
        <Tabs
          label={agent.name}
          tabs={TABS.map((t) => [t] as const)}
          value={tab}
          onChange={setTab}
        />
      }
    >
      <div
        className={
          overview
            ? "lg:grid lg:grid-cols-[minmax(0,1fr)_19rem] lg:gap-x-8"
            : ""
        }
      >
        <div className="min-w-0">
          {found}
          {went}
          {overview && (
            <Part title="Chosen by Lux from the code">
              <ol>
                {agent.route.map(({ part, why, read }) => (
                  <li
                    key={part}
                    className={`grid gap-x-3 py-[0.625rem] leading-[1.45] sm:grid-cols-[7rem_minmax(0,1fr)_auto] ${rule}`}
                  >
                    <span className="font-medium text-[#ededeb]">{part}</span>
                    <span className="text-[#c4c4c2]">
                      {why}{" "}
                      <code className="font-mono text-[#a4a4a2]">{read}</code>
                    </span>
                    {part === next?.part && <span className={small}>Next</span>}
                  </li>
                ))}
              </ol>
            </Part>
          )}
          {tab === "Settings" && (
            <Part title="Limits for each run">
              <List>
                {limits.map((l) => (
                  <Row key={l.id} name={l.name} does={l.does}>
                    <NumberField
                      label={`${l.name.toLowerCase()} limit`}
                      value={limit(l.id)}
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
          )}
        </div>
        {overview && <div className="min-w-0">{setup}</div>}
      </div>
    </Page>
  );
}
