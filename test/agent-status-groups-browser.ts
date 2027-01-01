import { middayTimeZone } from "./midday-time-zone.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { performanceDatabase } from "./performance-database.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createLux } from "./local-server.ts";
import { releaseCases } from "../scripts/test-cases.mjs";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { historyResult, historyType } from "../src/run-history.ts";
import { digest } from "../src/secrets.ts";
import {
  agentListGroup,
  agentListGroups,
  runOutcome,
  type AgentListGroup,
  type RunOutcome,
} from "../src/agent-status.ts";

// The Agents list groups agents by status. Failures this journey catches:
// - an agent lands in the wrong group, or none, for a run state, regression
//   result, queued start, schedule error or planned schedule stop;
// - a run that found bugs before it was blocked reads as a run without any;
// - a suspected report the Fixes feed shows is not counted as a finding, or
//   one without evidence is;
// - Postgres ordering or counting disagrees with the TypeScript rules;
// - groups repeat or split across hosted pages, or counts cover one page;
// - run marks are out of order, exceed ten, or misclassify a run;
// - the run marks' spoken label is out of order or miscounts a run;
// - a run that hits a known bug again counts as passing, or a drafted fix
//   replaces the agent's last test result;
// - a row offers the wrong next step;
// - collapsing a group, switching sort, a phone width or a color scheme
//   hides controls, breaks layout or loses the reorder menu;
// - the local and hosted lists disagree for the same data;
// - the run lookup index is unusable.
//
// The Runs list shows the same results, one line per run. Failures caught:
// - filtering by result returns a run with another result, or misses one,
//   because Postgres and the TypeScript rules disagree;
// - a result filter is accepted for agents, projects or findings;
// - a cursor from one result filter pages another;
// - a row's mark and its text disagree, or a day has no heading;
// - a filter that matches nothing reads as a workspace with no runs;
// - Runs offers New investigation, which belongs to Agents;
// - the row breaks the layout or the UI policy at a phone or desktop width,
//   in light or dark;
// - the local list filters differently from the hosted one.

type RunSpec =
  | "completed"
  | "stopped"
  | "failed"
  | "blocked"
  | "running"
  | "paused"
  | "fixed"
  | "still_failing"
  | "repair";
type Spec = {
  name: string;
  site?: "docs";
  // A number of findings: confirmed, or suspected reports from a run that
  // has no verifier. "unsupported" reports lack evidence. "duplicate" ones
  // are a known bug the run hit again.
  runs: (
    | RunSpec
    | [RunSpec, number, ("suspected" | "unsupported" | "duplicate")?]
  )[];
  regression?: boolean;
  scheduleDisabledReason?: string;
  waitsFor?: string;
  group: AgentListGroup;
  label: string;
  action?: string;
  marks: string;
};
const P = "passed",
  F = "findings",
  X = "failed",
  S = "stopped",
  A = "active";
const specs: Spec[] = [
  {
    name: "Checkout and refunds",
    runs: [
      ...Array<RunSpec>(7).fill("completed"),
      ["completed", 1],
      ["completed", 2],
      ["completed", 3],
    ],
    group: "findings",
    label: "3 findings",
    action: "Review",
    marks: [P, P, P, P, P, P, P, F, F, F].join(),
  },
  {
    name: "Cloud login verification",
    runs: ["completed", "failed", ["completed", 1]],
    group: "findings",
    label: "1 finding",
    action: "Review",
    marks: [P, X, F].join(),
  },
  {
    name: "Coupon regression",
    regression: true,
    runs: ["fixed", "still_failing"],
    group: "findings",
    label: "Regression failed",
    action: "Review",
    marks: [P, F].join(),
  },
  {
    name: "Stopped with a finding",
    runs: [["stopped", 1]],
    group: "findings",
    label: "1 finding",
    action: "Review",
    marks: F,
  },
  {
    name: "Blocked after two findings",
    runs: ["completed", ["blocked", 2]],
    group: "findings",
    label: "2 findings",
    action: "Review",
    marks: [P, F].join(),
  },
  {
    name: "Single-session report",
    runs: ["completed", ["completed", 1, "suspected"]],
    group: "findings",
    label: "1 finding",
    action: "Review",
    marks: [P, F].join(),
  },
  {
    name: "Pricing page",
    runs: ["completed", "failed"],
    group: "unfinished",
    label: "Run failed",
    action: "Retry",
    marks: [P, X].join(),
  },
  {
    name: "Signup flow",
    runs: ["completed", "blocked"],
    group: "unfinished",
    label: "Blocked",
    action: "Open run",
    marks: [P, X].join(),
  },
  {
    name: "Nightly smoke test",
    runs: ["completed"],
    scheduleDisabledReason: "Monthly run allowance reached.",
    group: "unfinished",
    label: "Schedule turned off",
    action: "Edit",
    marks: P,
  },
  {
    name: "Search and filters",
    runs: ["completed", "running"],
    group: "active",
    label: "Running",
    action: "Open run",
    marks: [P, A].join(),
  },
  {
    name: "Billing settings",
    runs: ["paused"],
    group: "active",
    label: "Paused",
    action: "Open run",
    marks: A,
  },
  {
    name: "Onboarding emails",
    runs: [],
    waitsFor: "Search and filters",
    group: "active",
    label: "Waiting for Search and filters to finish",
    marks: "",
  },
  {
    name: "Saved addresses",
    runs: [
      ["completed", 1],
      ["completed", 1, "duplicate"],
    ],
    group: "findings",
    label: "Bug happened again",
    action: "Review",
    marks: [F, F].join(),
  },
  {
    name: "Search results",
    runs: [["completed", 1], "repair"],
    group: "findings",
    label: "1 finding",
    action: "Review",
    marks: F,
  },
  {
    name: "docs.stripe.com",
    site: "docs",
    runs: Array<RunSpec>(12).fill("completed"),
    group: "passing",
    label: "No findings",
    marks: Array(10).fill(P).join(),
  },
  {
    name: "Marketing site",
    runs: [["completed", 1], "completed"],
    scheduleDisabledReason: "Schedule end reached.",
    group: "passing",
    label: "No findings",
    marks: [F, P].join(),
  },
  {
    name: "Report without evidence",
    runs: [["completed", 1, "unsupported"]],
    group: "passing",
    label: "No findings",
    marks: P,
  },
  {
    name: "Account settings",
    runs: [],
    group: "none",
    label: "Not run yet",
    action: "Run now",
    marks: "",
  },
  {
    name: "Team invites",
    runs: ["completed", "stopped"],
    group: "none",
    label: "Stopped",
    action: "Run now",
    marks: [P, S].join(),
  },
];
const expectedOrder = agentListGroups.flatMap((group) =>
  specs.filter((spec) => spec.group === group).map((spec) => spec.name),
);
const expectedCounts = Object.fromEntries(
  agentListGroups.map((group) => [
    group,
    specs.filter((spec) => spec.group === group).length,
  ]),
);
const titles: Record<AgentListGroup, string> = {
  findings: "Findings to review",
  unfinished: "Couldn't finish",
  active: "In progress",
  passing: "Passing",
  none: "No result yet",
};

type Insert = (
  kind: string,
  data: Record<string, unknown>,
) => Promise<Record<string, any>>;
type Update = (
  kind: string,
  id: string,
  data: Record<string, unknown>,
) => Promise<unknown>;
// Same records for both stores, inserted in the same order.
async function seed(insert: Insert, update: Update) {
  const acme = await insert(
    "project",
    projectSchema.parse({ name: "Acme app", origin: "https://app.acme.test" }),
  );
  const docs = await insert(
    "project",
    projectSchema.parse({
      name: "Stripe docs",
      origin: "https://docs.stripe.com",
    }),
  );
  const agents = new Map<string, Record<string, any>>();
  const latest = new Map<string, string>();
  for (const [index, spec] of specs.entries()) {
    const project = spec.site === "docs" ? docs : acme;
    const agent = await insert("agent", {
      ...agentSchema.parse({ name: spec.name, projectId: project.id }),
      listOrder: index,
      ...(spec.regression
        ? {
            regression: {
              findingId: randomUUID(),
              origin: project.origin,
            },
          }
        : {}),
      ...(spec.scheduleDisabledReason
        ? { scheduleDisabledReason: spec.scheduleDisabledReason }
        : {}),
    });
    agents.set(spec.name, agent);
    for (const [position, entry] of spec.runs.entries()) {
      const [kind, count, report] = Array.isArray(entry)
        ? entry
        : [entry, 0, undefined];
      const state =
        kind === "fixed" || kind === "still_failing" || kind === "repair"
          ? "completed"
          : kind;
      const ended = ["completed", "stopped", "failed"].includes(state);
      const run = await insert("run", {
        agentId: agent.id,
        snapshot: { agent, project },
        state,
        phase: "explore",
        execution: "openai_hosted",
        verifierSessionIds: [],
        actions: 3,
        deadline: Date.now() + 60000,
        cleanPasses: 0,
        discoveryVersion: 1,
        ...(ended ? { completedAt: new Date().toISOString() } : {}),
        ...(kind === "fixed" || kind === "still_failing"
          ? { fixResult: { status: kind, evidenceId: randomUUID() } }
          : {}),
        ...(kind === "repair"
          ? {
              repairResult: {
                number: 247,
                url: "https://github.com/acme/app/pull/247",
                commit: "a".repeat(40),
                state: "draft",
              },
              repair: {
                findingId: randomUUID(),
                repository: "acme/app",
                baseSha: "a".repeat(40),
                startSha: "a".repeat(40),
                branch: "lux/fix",
                title: "Fix checkout",
                expected: "The order is placed.",
                actual: "The order is rejected.",
                steps: "Open checkout and place the order.",
                revision: 1,
              },
            }
          : {}),
      });
      latest.set(spec.name, run.id);
      for (let finding = 0; finding < count; finding++)
        await insert("finding", {
          projectId: project.id,
          runId: run.id,
          title: `${spec.name} finding ${position}.${finding}`,
          surface: `${project.origin}/checkout`,
          impact: "Customers cannot finish checkout.",
          suggestedFix: "Keep the saved values.",
          severity: "medium",
          expected: "The order is placed.",
          actual: "The order is rejected.",
          steps: "Open checkout and place the order.",
          basis: "Checkout accepts saved values.",
          verification: "Reproduced in a fresh session.",
          status:
            report === "duplicate"
              ? "duplicate"
              : report
                ? "suspected"
                : "confirmed",
          ...(report === "duplicate" ? { duplicateOf: randomUUID() } : {}),
          evidenceIds: report === "suspected" ? [randomUUID()] : [],
          fingerprint: `${spec.name}-${position}-${finding}`,
        });
    }
  }
  for (const spec of specs)
    if (spec.waitsFor)
      await update("agent", agents.get(spec.name)!.id, {
        queuedStart: {
          requestedAt: new Date().toISOString(),
          waitingForRunId: latest.get(spec.waitsFor),
          waitingForAgentName: spec.waitsFor,
        },
      });
}

type Row = {
  name: string;
  label: string;
  action: string;
  marks: number;
  marksLabel: string;
};
async function sortList(page: Page, name = "By status") {
  await page.getByRole("button", { name: /^Filter( |$)/ }).click();
  await page.getByRole("combobox", { name: "Sort agents" }).click();
  await page.getByRole("option", { name }).click();
  await page.getByRole("button", { name: "Apply", exact: true }).click();
}
async function renderedList(page: Page) {
  await page.locator(".agent-groups").waitFor();
  const headings = await page
    .locator(".agent-group-heading")
    .evaluateAll((items) =>
      items.map((item) => item.textContent.replace(/\s+/g, " ").trim()),
    );
  const rows: Row[] = await page
    .locator("li.agent-list-row")
    .evaluateAll((items) =>
      items.map((item) => ({
        name: item.querySelector(".name")!.textContent,
        label: item.querySelector(".agent-list-outcome")!.textContent,
        action:
          item.querySelector(".agent-list-action button")?.textContent ?? "",
        marks: item.querySelectorAll(".agent-run-marks i[data-outcome]").length,
        marksLabel:
          item.querySelector(".agent-run-marks")!.getAttribute("aria-label") ??
          "",
      })),
    );
  return { headings, rows };
}
function assertList(list: Awaited<ReturnType<typeof renderedList>>) {
  assert.deepEqual(
    list.headings,
    agentListGroups.map((group) => `${titles[group]}${expectedCounts[group]}`),
  );
  assert.deepEqual(
    list.rows.map((row) => row.name),
    expectedOrder,
  );
  for (const row of list.rows) {
    const spec = specs.find((item) => item.name === row.name)!;
    assert.equal(row.label, spec.label, row.name);
    assert.equal(row.action, spec.action ?? "", row.name);
    assert.equal(
      row.marks,
      spec.marks ? spec.marks.split(",").length : 0,
      row.name,
    );
    assert.equal(row.marksLabel, marksLabel(spec.marks), row.name);
  }
}
// Screen readers hear each run in the order the marks show.
const spokenOutcomes: Record<string, string> = {
  passed: "no findings",
  findings: "found bugs",
  failed: "didn't finish",
  stopped: "stopped",
  active: "in progress",
};
function marksLabel(marks?: string) {
  if (!marks) return "";
  const outcomes = marks.split(",");
  return `Last ${outcomes.length === 1 ? "run" : `${outcomes.length} runs`}, oldest first: ${outcomes.map((outcome) => spokenOutcomes[outcome]).join(", ")}`;
}

const legacyFilters: [string, RunOutcome[] | undefined][] = [
  ["Found bugs", ["findings"]],
  ["Didn't finish", ["failed", "stopped"]],
  // Last, so the screenshots show the whole list.
  ["All", undefined],
];
const runFilters = [
  ["Bugs found", "Outcome"],
  ["Failed", "Status"],
  ["Bug still present", "Outcome"],
  ["Fix", "Type"],
  ["All", ""],
] as const;
async function renderedRuns(page: Page) {
  await page.locator(".run-days .run-row").first().waitFor();
  return page.locator(".run-days .run-row").evaluateAll((items) =>
    items.map((item) => ({
      agent: item.querySelector(".run-agent")!.textContent,
      result: item.querySelector(".run-result")!.textContent,
      outcome: item.getAttribute("data-outcome") ?? "—",
      state: item.getAttribute("data-state")!,
      mark: item.querySelector(".run-status")!.textContent.toLowerCase(),
      day: item.closest("section")!.querySelector("h3")!.textContent,
    })),
  );
}
// Each filter shows only its results, and as many as the API reports.
async function assertRunFilters(
  page: Page,
  expected: Map<string, number>,
  pageSize: number,
  tap = false,
) {
  const shown: Record<string, Awaited<ReturnType<typeof renderedRuns>>> = {};
  for (const [name, field] of runFilters) {
    const button = page.getByRole("button", { name: /^Filter( \(\d+\))?$/ });
    await (tap ? button.tap() : button.click());
    const dialog = page.getByRole("dialog");
    if (field) {
      for (const label of ["Type", "Status", "Outcome"]) {
        const control = dialog.getByRole("combobox", {
          name: label,
          exact: true,
        });
        if (label !== field && (await control.innerText()).trim() === "Any")
          continue;
        await control.click();
        await page
          .getByRole("option", {
            name: label === field ? name : "Any",
            exact: true,
          })
          .click();
      }
      await dialog.getByRole("button", { name: "Apply" }).click();
    } else await dialog.getByRole("button", { name: "Clear filters" }).click();
    await page.waitForFunction(
      ([count, field, name]) => {
        const rows = [...document.querySelectorAll(".run-days .run-row")];
        return (
          rows.length === count &&
          rows.every(
            (row) =>
              !field ||
              (field === "Outcome"
                ? row.getAttribute("data-outcome")
                : row.querySelector(".run-" + field.toLowerCase())
                    ?.textContent) === name,
          )
        );
      },
      [Math.min(expected.get(name)!, pageSize), field, name] as const,
    );
    if (name === "Fix") {
      const row = page.locator(".run-row").first();
      assert.equal(
        await row.locator(".run-result a").getAttribute("href"),
        "https://github.com/acme/app/pull/247",
      );
      // Check that the stretched row link does not intercept the PR.
      await row.locator(".run-result a").click({ trial: true });
      await row.locator(".run-agent").focus();
      await page.keyboard.press("Tab");
      assert.ok(
        await row
          .locator(".run-result a")
          .evaluate((a) => a === document.activeElement),
      );
    }
    const rows = await renderedRuns(page);
    for (const row of rows) {
      assert.equal(row.mark, row.state, row.agent);
      assert.equal(row.day, "Today", row.agent);
      assert.notEqual(row.result, "", row.agent);
    }
    shown[name] = rows;
  }
  return shown;
}

const output = "test-results/agent-status-groups";
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipt: Record<string, unknown> = {
  test: "test/agent-status-groups-browser.ts",
  agents: specs.map(({ name, group, label, action, marks }) => ({
    name,
    group,
    label,
    action,
    marks,
  })),
  checks: [] as unknown[],
};
const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
let hosted: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
let local: Awaited<ReturnType<typeof createLux>> | undefined;
let browser: Browser | undefined;
const directory = await mkdtemp(join(tmpdir(), "lux-agent-groups-"));
try {
  hosted = await createHostedHTTPFixture();
  const userId = `user_token_journey_${randomUUID()}`;
  const owner = `clerk:${userId}`;
  const store = new PostgresStore(owner, hosted.pool);
  await seed(
    (kind, data) => store.insert(kind as never, data as never),
    (kind, id, data) => store.update(kind as never, id, data as never),
  );

  // API: every page reports full group counts; groups never repeat across
  // pages; Postgres groups match the TypeScript rules for each agent.
  const value = `lux_${randomBytes(32).toString("base64url")}`;
  await hosted.pool.query(
    "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,'Agent groups',$3,$4,now()+interval '1 hour')",
    [randomUUID(), owner, digest(value), ["read"]],
  );
  const search = async (body: Record<string, unknown>) => {
    const response = await fetch(hosted!.origin + "/api/v1/history/search", {
      method: "POST",
      headers: {
        authorization: `Bearer ${value}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "agent", agentStatus: "active", ...body }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const items: any[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await search({ agentGroup: "status", pageSize: 4, cursor });
    assert.deepEqual(page.groupCounts, expectedCounts);
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
    pages++;
  } while (cursor);
  assert.equal(pages, Math.ceil(specs.length / 4));
  assert.deepEqual(
    items.map((item) => item.name),
    expectedOrder,
  );
  for (const item of items) {
    const spec = specs.find((entry) => entry.name === item.name)!;
    assert.equal(item.listGroup, spec.group, item.name);
    assert.equal(
      agentListGroup(item, item.latestRun),
      item.listGroup,
      `TypeScript and Postgres disagree for ${item.name}`,
    );
    assert.equal(item.recentRuns.join(), spec.marks, item.name);
  }
  const flat = await search({ agentSort: "name", pageSize: 25 });
  assert.equal(flat.groupCounts, undefined);
  assert.ok(flat.items.every((item: any) => item.listGroup === undefined));
  const client = await hosted.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL enable_seqscan=off");
    const plan = (
      await client.query(
        "EXPLAIN SELECT id FROM lux_records WHERE owner=$1 AND kind='run' AND data->>'agentId'=$2 ORDER BY sequence DESC LIMIT 10",
        [owner, items[0].id],
      )
    ).rows
      .map((row) => row["QUERY PLAN"])
      .join("\n");
    assert.match(plan, /lux_runs_agent/);
    await client.query("ROLLBACK");
  } finally {
    client.release();
  }
  // Runs filtered by result: Postgres keeps exactly the runs the TypeScript
  // rules give that result.
  const runSearch = async (body: Record<string, unknown>, status = 200) => {
    const response = await fetch(hosted!.origin + "/api/v1/history/search", {
      method: "POST",
      headers: {
        authorization: `Bearer ${value}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  };
  const everyRun = async (runOutcomes?: RunOutcome[]) => {
    const found: any[] = [];
    let next: string | undefined;
    do {
      const result = await runSearch({
        kind: "run",
        pageSize: 7,
        cursor: next,
        runOutcomes,
      });
      found.push(...result.items);
      next = result.nextCursor ?? undefined;
    } while (next);
    return found;
  };
  const allRuns = await everyRun();
  const runCounts = new Map<string, number>();
  for (const [name, outcomes] of legacyFilters) {
    const want = allRuns
      .filter((run) => !outcomes || outcomes.includes(runOutcome(run)))
      .map((run) => run.id);
    assert.ok(want.length > 0, `${name} needs a seeded run`);
    assert.deepEqual(
      (await everyRun(outcomes)).map((run) => run.id),
      want,
      `Postgres and TypeScript disagree for ${name}`,
    );
  }
  for (const [name, field] of runFilters) {
    const want = allRuns.filter((run) =>
      field === "Outcome"
        ? historyResult(run) === name
        : field === "Type"
          ? historyType(run) === name
          : field === "Status"
            ? run.state === name.toLowerCase()
            : true,
    );
    assert.ok(want.length > 0, name);
    runCounts.set(name, want.length);
  }
  await runSearch({ kind: "agent", runOutcomes: ["findings"] }, 400);
  const firstFindings = await runSearch({
    kind: "run",
    pageSize: 1,
    runOutcomes: ["findings"],
  });
  await runSearch(
    {
      kind: "run",
      pageSize: 1,
      runOutcomes: ["failed"],
      cursor: firstFindings.nextCursor,
    },
    400,
  );
  (receipt.checks as unknown[]).push({
    check: "hosted API run results",
    counts: Object.fromEntries(runCounts),
  });
  (receipt.checks as unknown[]).push({
    check: "hosted API",
    pages,
    pageSize: 4,
    groupCounts: expectedCounts,
    order: expectedOrder,
    runIndex: "lux_runs_agent",
  });

  // Hosted browser: the bounded list, at desktop and phone widths, light and dark.
  browser = await chromium.launch();
  const clerk = clerkBuildFixture();
  const hostedPage = async (
    viewport: { width: number; height: number },
    colorScheme: "light" | "dark",
    section = "agents",
  ) => {
    const context = await browser!.newContext({
      viewport,
      colorScheme,
      reducedMotion: "reduce",
      timezoneId: middayTimeZone(),
      ...(viewport.width < 600 ? { hasTouch: true, isMobile: true } : {}),
    });
    await context.route(`${clerk.issuer}/**`, (route) => route.abort());
    // Read before the session is signed. Clerk sends a browser to its own site
    // when the session is older than this.
    const signedInAt = String(Math.floor(Date.now() / 1000));
    await context.addCookies([
      {
        name: "__session",
        value: hosted!.token(userId),
        url: hosted!.origin,
        httpOnly: true,
        sameSite: "Lax",
      },
      {
        name: "__client_uat",
        value: signedInAt,
        url: hosted!.origin,
      },
    ]);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => {
      // The sign-in script comes from the internet, which can fail here.
      if (!error.message.includes("failed_to_load_clerk_js"))
        errors.push(error.message);
    });
    await page.goto(`${hosted!.origin}/#${section}`);
    if (section === "agents") await sortList(page);
    return { page, errors, context };
  };
  const desktop = { width: 1280, height: 1200 };
  const phone = { width: 390, height: 2000 };
  const views = releaseCases(
    [
      ["desktop", desktop],
      ["phone", phone],
    ] as const,
    ["light", "dark"] as const,
  );
  let hostedRows: Row[] = [];
  for (const [[label, viewport], scheme] of views) {
    const { page, errors, context } = await hostedPage(viewport, scheme);
    if (label === "phone") {
      // Phones start with the groups that need nothing collapsed.
      await page.locator(".agent-groups").waitFor();
      for (const group of ["Passing", "No result yet"]) {
        const toggle = page.getByRole("button", {
          name: new RegExp(`^${group}`),
        });
        assert.equal(await toggle.getAttribute("aria-expanded"), "false");
        await toggle.tap();
      }
    }
    const list = await renderedList(page);
    assertList(list);
    if (label === "desktop" && scheme === "light") hostedRows = list.rows;
    const report = await checkPage(page, policy);
    const contrastProof = await reviewUnmeasuredContrast(page, report.findings);
    const measured = new Set(contrastProof.map((proof) => proof.selector));
    assert.deepEqual(
      report.findings.filter((finding) => !measured.has(finding.selector)),
      [],
      `${label} ${scheme}`,
    );
    await page.screenshot({
      path: `${output}/hosted-${label}-${scheme}.png`,
      fullPage: true,
    });
    assert.deepEqual(errors, []);
    (receipt.checks as unknown[]).push({
      check: "hosted browser",
      findings: report.findings,
      contrastProof,
      viewport: label,
      scheme,
      lintapple: "no findings",
      screenshot: `${output}/hosted-${label}-${scheme}.png`,
    });
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }

  // The first agent has ten runs. Wait past the temporary fragment for
  // the address of that agent or its latest run.
  const { slug } = (
    await hosted.pool.query("SELECT lux_workspace_slug($1) AS slug", [owner])
  ).rows[0];
  const workspace = `${hosted.origin}/${slug}`;

  // Collapse, sort change and reorder menu on the hosted desktop list.
  {
    const { page, errors, context } = await hostedPage(desktop, "light");
    await page.locator(".agent-groups").waitFor();
    const passing = page.getByRole("button", { name: /^Passing/ });
    await passing.click();
    assert.equal(await passing.getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator("#agent-group-passing").isHidden(), true);
    assert.equal(
      await page.locator(".agent-group-header", { has: passing }).textContent(),
      "Passing3",
    );
    await passing.click();
    assert.equal(await page.locator("#agent-group-passing").isVisible(), true);
    await sortList(page, "Custom order");
    await page.locator(".agent-groups").waitFor({ state: "detached" });
    await page
      .locator("li.agent-list-row")
      .nth(specs.length - 1)
      .waitFor();
    assert.deepEqual(
      await page.locator("li.agent-list-row .name").allTextContents(),
      specs.map((spec) => spec.name),
    );
    await page
      .getByRole("button", { name: "Actions for Cloud login verification" })
      .click();
    await page.getByRole("menuitem", { name: "Move up" }).waitFor();
    await page.keyboard.press("Escape");
    await sortList(page, "By status");
    await page.locator(".agent-groups").waitFor();
    await page
      .getByRole("button", { name: "Actions for Cloud login verification" })
      .click();
    await page.getByRole("menu").waitFor();
    assert.equal(
      await page.getByRole("menuitem", { name: "Move up" }).count(),
      0,
    );
    await page.keyboard.press("Escape");
    await page.getByRole("menu").waitFor({ state: "detached" });
    await page
      .getByRole("button", { name: "Review for Checkout and refunds" })
      .click();
    await page.waitForURL(`${workspace}/run/10`);
    assert.deepEqual(errors, []);
    (receipt.checks as unknown[]).push({
      check: "hosted interactions",
      steps: [
        "Collapse and expand Passing",
        "Custom order shows a flat list with Move up",
        "By status hides Move up",
        "Review opens the latest run",
      ],
    });
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }

  // An open agent keeps the server-paged list beside it on wide screens.
  {
    const { page, errors, context } = await hostedPage(desktop, "dark");
    await page.locator(".agent-groups").waitFor();
    await page
      .locator("li.agent-list-row")
      .filter({ hasText: "Checkout and refunds" })
      .locator(".row-link")
      .click();
    await page.waitForURL(`${workspace}/agent/1/checkout-and-refunds`);
    await page
      .getByRole("button", { name: "Show agents", exact: true })
      .click();
    const navigator = page.getByRole("navigation", { name: "Agents" });
    await navigator.locator(".agent-groups").waitFor();
    const rows = await navigator
      .locator("li.agent-list-row")
      .evaluateAll((items) =>
        items.map((item) => ({
          name: item.querySelector(".name")!.textContent,
          label: item.querySelector(".agent-list-outcome")!.textContent,
        })),
      );
    assert.deepEqual(
      rows,
      hostedRows.map(({ name, label }) => ({ name, label })),
    );
    assert.equal(
      await navigator.locator('a[aria-current="page"] .name').textContent(),
      "Checkout and refunds",
    );
    // The agent pane's measured-by-pixel text is reviewed the same way as on
    // the agent page.
    const report = await checkPage(page, policy);
    const contrastProof = await reviewUnmeasuredContrast(page, report.findings);
    const measured = new Set(contrastProof.map((proof) => proof.selector));
    assert.deepEqual(
      report.findings.filter((finding) => !measured.has(finding.selector)),
      [],
      "hosted agent with list",
    );
    await page.screenshot({ path: `${output}/hosted-agent-with-list.png` });
    assert.deepEqual(errors, []);
    (receipt.checks as unknown[]).push({
      check: "hosted agent with list",
      lintapple: "no findings",
      contrastProof,
      screenshot: `${output}/hosted-agent-with-list.png`,
    });
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }

  // Hosted Runs list: one line per run under its day, filtered by result.
  let hostedRuns: Awaited<ReturnType<typeof assertRunFilters>> | undefined;
  for (const [[label, viewport], scheme] of views) {
    // Open Runs by its own link. Next restores the URL it loaded with while
    // the page starts, so a hash set before then is lost.
    const { page, errors, context } = await hostedPage(
      viewport,
      scheme,
      "runs",
    );
    await page.getByRole("heading", { level: 1, name: "Runs" }).waitFor();
    const shown = await assertRunFilters(
      page,
      runCounts,
      25,
      label === "phone",
    );
    if (label === "desktop" && scheme === "light") hostedRuns = shown;
    assert.equal(await page.locator("#new-agent").count(), 0);
    assert.equal(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
      true,
      `${label} ${scheme} fits its width`,
    );
    const report = await checkPage(page, policy);
    const contrastProof = await reviewUnmeasuredContrast(page, report.findings);
    const measured = new Set(contrastProof.map((proof) => proof.selector));
    assert.deepEqual(
      report.findings.filter((finding) => !measured.has(finding.selector)),
      [],
      `runs ${label} ${scheme}`,
    );
    await page.screenshot({
      path: `${output}/hosted-runs-${label}-${scheme}.png`,
      fullPage: true,
    });
    // A filter with no match says so, and keeps the filter in reach.
    if (label === "desktop" && scheme === "light") {
      await page
        .getByRole("searchbox", { name: "Search", exact: true })
        .fill("no such run");
      await page.getByText("No matching runs", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Filter", exact: true }).waitFor();
    }
    assert.deepEqual(errors, []);
    (receipt.checks as unknown[]).push({
      check: "hosted runs list",
      viewport: label,
      scheme,
      findings: report.findings,
      contrastProof,
      screenshot: `${output}/hosted-runs-${label}-${scheme}.png`,
    });
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }

  // Local workspace: the same records render the same list.
  process.env.OPENAI_API_KEY = "offline-test-not-real";
  local = await createLux({ directory, port: 0, worker: false });
  await seed(
    async (kind, data) => local!.store.insert(kind as never, data as never),
    async (kind, id, data) =>
      local!.store.update(kind as never, id, data as never),
  );
  const page = await browser.newPage({
    viewport: desktop,
    reducedMotion: "reduce",
    timezoneId: middayTimeZone(),
  });
  await page.goto(`${local.origin}/#agents`);
  await sortList(page);
  const list = await renderedList(page);
  assertList(list);
  assert.deepEqual(list.rows, hostedRows);
  await page.screenshot({
    path: `${output}/local-desktop.png`,
    fullPage: true,
  });
  (receipt.checks as unknown[]).push({
    check: "local browser matches hosted",
    screenshot: `${output}/local-desktop.png`,
  });
  // The local Runs list keeps the same runs under each filter.
  await page.evaluate(() => (window.location.hash = "runs"));
  await page.getByRole("heading", { level: 1, name: "Runs" }).waitFor();
  const localRuns = await assertRunFilters(page, runCounts, 50);
  const summary = (
    rows: { agent: string; result: string; outcome: string }[],
  ) =>
    rows.map((row) => `${row.agent} | ${row.result} | ${row.outcome}`).sort();
  for (const [name] of runFilters)
    if (runCounts.get(name)! <= 25)
      assert.deepEqual(
        summary(localRuns[name]!),
        summary(hostedRuns![name]!),
        `local and hosted disagree for ${name}`,
      );
  await page.screenshot({
    path: `${output}/local-runs-desktop.png`,
    fullPage: true,
  });
  (receipt.checks as unknown[]).push({
    check: "local runs list matches hosted",
    screenshot: `${output}/local-runs-desktop.png`,
  });
  await page.evaluate(() => (window.location.hash = "agents"));
  await page.locator(".agent-groups").waitFor();
  // Typing in Test an app must not move the dialog under the pointer.
  await page.locator("#new-agent").click();
  await page.getByRole("button", { name: "Test an app", exact: true }).click();
  const create = page.getByRole("dialog", { name: "Test an app" });
  const prompt = create.getByLabel("What should Lux test?");
  await prompt.waitFor();
  const before = await prompt.boundingBox();
  await prompt.pressSequentially("C");
  await create.getByRole("group", { name: "Examples" }).waitFor({
    state: "detached",
  });
  const after = await prompt.boundingBox();
  assert.equal(after!.y, before!.y, "the field stays put while typing");
  await prompt.fill("");
  await create
    .getByRole("group", { name: "Examples" })
    .getByRole("button")
    .first()
    .click();
  assert.notEqual(await prompt.inputValue(), "");
  await page.keyboard.press("Escape");
  // Leaving Agents closes the window; coming back doesn't reopen it.
  const investigation = page.locator("#new-investigation");
  await page.locator("#new-agent").click();
  await investigation.waitFor();
  await page.evaluate(() => (window.location.hash = "runs"));
  await page.getByRole("heading", { level: 1, name: "Runs" }).waitFor();
  await page.evaluate(() => (window.location.hash = "agents"));
  await page.locator(".page-top h1", { hasText: "Agents" }).waitFor({
    state: "attached",
  });
  await page.locator("#new-agent").waitFor({ state: "attached" });
  assert.equal(await investigation.count(), 0, "The window stays closed");
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify({ ...receipt, result: "passed" }, null, 2),
  );
  console.log(`Agent status groups passed. Receipt: ${output}/receipt.json`);
} finally {
  await browser?.close();
  await local?.close();
  await hosted?.close();
  await database.close();
  await rm(directory, { recursive: true, force: true });
}
