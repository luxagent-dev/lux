import { checkPage } from "./ui-audit.ts";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import "node:child_process";
import "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { seedRunState } from "./run-fixture.ts";

// Synthetic local state only. No workers or provider calls.
const directory = await mkdtemp(join(tmpdir(), "lux-bugs-home-"));
const output = "test-results/bugs-home";
await mkdir(output, { recursive: true });
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [];
try {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const audit = async (name: string, requireClean = true) => {
    await page.waitForFunction(() =>
      document
        .getAnimations()
        .every(
          (a) =>
            a.playState === "finished" ||
            a.effect?.getComputedTiming().iterations === Infinity,
        ),
    );
    const report = await checkPage(page, policy);
    reports.push({ name, ...report });
    await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
    await page.screenshot({ path: `${output}/${name}.png`, fullPage: true });
    if (requireClean) assert.deepEqual(report.findings, [], name);
  };
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 960 });
    await page.goto(app.origin);
    await page
      .getByRole("heading", { name: "Find your first bug.", exact: true })
      .waitFor();
    assert(
      await page
        .getByRole("searchbox", { name: "Search", exact: true })
        .isHidden(),
    );
    assert.equal(
      await page
        .getByRole("button", { name: "Create agent", exact: true })
        .count(),
      0,
    );
    await audit(`empty-${width}`);
    await page
      .getByRole("button", { name: "Start testing", exact: true })
      .click();
    await page.getByRole("dialog").waitFor();
    await page.getByLabel("Application URL").waitFor();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
  }
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Docs", origin: "https://docs.example.test" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Docs reader",
      task: "Read the docs",
      maxCostCents: 100,
    }),
  );
  await page.goto(app.origin);
  await page
    .getByRole("heading", { name: "Ready to test your app.", exact: true })
    .waitFor();
  await page
    .getByRole("button", { name: "Run Docs reader", exact: true })
    .waitFor();
  await audit("ready");
  const run = await app.runner.startRun(agent.id);
  for (const [state, title] of [
    ["queued", "Waiting to test Docs…"],
    ["paused", "Test paused."],
    ["blocked", "The test needs your attention."],
  ] as const) {
    app.store.update("run", run.id, { state });
    await page.reload();
    await page.getByRole("heading", { name: title, exact: true }).waitFor();
    await page.getByRole("button", { name: "View run", exact: true }).waitFor();
  }
  app.store.update("run", run.id, { state: "running" });
  await page.reload();
  await page
    .getByRole("heading", { name: "Testing Docs…", exact: true })
    .waitFor();
  await audit("running");
  await page.getByRole("button", { name: "View run", exact: true }).click();
  await page.waitForURL(`**/#run/${run.id}`);
  app.store.update("run", run.id, { state: "completed" });
  await page.goto(app.origin);
  await page
    .getByRole("heading", {
      name: "No bugs found in the last run.",
      exact: true,
    })
    .waitFor();
  await page.getByRole("button", { name: "Run again", exact: true }).waitFor();
  await audit("completed");
  await seedRunState(app.store, run.id, "failed");
  await page.reload();
  await page
    .getByRole("heading", {
      name: "The last run could not finish.",
      exact: true,
    })
    .waitFor();
  await audit("failed");
  const finding = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Saved document loses text",
    severity: "medium",
    surface: "/editor",
    expected: "Saved text stays",
    actual: "Text is missing",
    basis: "Observed save and reload",
    steps: "Save and reload",
    evidenceIds: [],
    status: "confirmed",
    fingerprint: "home-fixture",
    queueState: "in_progress",
    priority: "high",
  });
  await page.goto(app.origin + "/#findings");
  await page.getByText("Saved document loses text", { exact: true }).waitFor();
  for (const width of [320, 390, 1440]) {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 960 });
      await page.emulateMedia({ colorScheme });
      await page.goto(app.origin + "/#findings");
      await page
        .getByText("Saved document loses text", { exact: true })
        .waitFor();
      const all = page
        .locator(".finding-inbox-tabs")
        .getByRole("button", { name: "All", exact: true });
      const area = await all.boundingBox();
      assert(
        area && area.width >= 44 && area.height >= 44,
        "Finding filters need a usable pointer target.",
      );
      await audit(`populated-${width}-${colorScheme}`);
    }
  }
  // Severity, workflow, and priority describe different facts. Cards expose the
  // first two, while Manage retains the editable priority and state.
  for (const [severity, bars] of [
    ["low", 1],
    ["medium", 2],
    ["high", 3],
    ["critical", 4],
  ] as const) {
    app.store.update("finding", finding.id, { severity });
    await page.reload();
    const card = page.locator(`[data-finding-id="${finding.id}"]`);
    await card
      .getByText(`${severity[0]!.toUpperCase()}${severity.slice(1)} severity`, {
        exact: true,
      })
      .waitFor();
    assert.equal(
      await card
        .locator('.finding-severity-meter [data-active="true"]')
        .count(),
      bars,
    );
    assert(await card.getByText("In progress", { exact: true }).isVisible());
    assert.equal(await card.locator("time").count(), 0);
    assert.equal(
      await card.getByText("High priority", { exact: true }).count(),
      0,
    );
  }
  await page.route("**/api/findings/search", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.workflow = body.workflow.map((state: { key: string; name: string }) =>
      state.key === "in_progress"
        ? { ...state, name: "Reviewing changes" }
        : state,
    );
    await route.fulfill({ json: body });
  });
  await page.reload();
  const card = page.locator(`[data-finding-id="${finding.id}"]`);
  await card.getByText("Reviewing changes", { exact: true }).waitFor();
  await card.getByRole("button", { name: "Manage", exact: true }).click();
  assert.match(
    await page
      .getByRole("combobox", { name: "Priority", exact: true })
      .innerText(),
    /High/,
  );
  assert.match(
    await page
      .getByRole("combobox", { name: "State", exact: true })
      .innerText(),
    /Reviewing changes/,
  );
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await audit("severity-and-configured-workflow");
  await page.unroute("**/api/findings/search");
  // A queue with closed bugs still needs its filters to retrieve those bugs.
  await page.route("**/api/findings/search", (route) =>
    route.fulfill({
      json: {
        items: [],
        total: 0,
        page: 1,
        pageSize: 50,
        workflow: [],
        projects: [],
      },
    }),
  );
  await page.reload();
  await page
    .getByRole("heading", {
      name: "No findings to review.",
      exact: true,
    })
    .waitFor();
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  assert(
    await page
      .getByRole("combobox", { name: "Filter by state", exact: true })
      .isVisible(),
  );
  await page.keyboard.press("Escape");
  assert(await page.getByRole("button", { name: /Reviewed/ }).isVisible());
  assert(
    await page
      .getByRole("searchbox", { name: "Search findings", exact: true })
      .isVisible(),
  );
  await page.unroute("**/api/findings/search");
  // A shared queue can have bugs even when the signed-in owner's queue is empty.
  const ownState = await (
    await page.request.get(app.origin + "/api/state")
  ).json();
  await page.route("**/api/state*", (route) =>
    route.fulfill({ json: { ...ownState, findings: [] } }),
  );
  await page.route("**/api/findings/workspaces", (route) =>
    route.fulfill({
      json: [
        {
          owner: "shared-test",
          name: "Shared queue",
          current: false,
          role: "member",
        },
      ],
    }),
  );
  await page.reload();
  await page.getByText("Saved document loses text", { exact: true }).waitFor();
  assert(
    await page
      .getByRole("searchbox", { name: "Search findings", exact: true })
      .isVisible(),
  );
  await page.goto(app.origin + "/#agents");
  await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
  if (
    await page
      .getByRole("button", { name: "Lux home", exact: true })
      .isVisible()
  ) {
    await page.getByRole("button", { name: "Lux home", exact: true }).click();
    await page.waitForURL("**/#feed");
  }
  await page.unroute("**/api/state*");
  await page.unroute("**/api/findings/workspaces");
  const {
    id: _id,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    ...original
  } = app.store.get("run", run.id);
  const native = app.store.insert("run", {
    ...original,
    execution: "openai_hosted",
    state: "completed",
    snapshot: {
      ...original.snapshot,
      agent: { ...original.snapshot.agent, mode: "vanilla" },
    },
    nativeCheck: {
      findingId: app.store.list("finding")[0]!.id,
      sourceRunId: run.id,
      surface: "https://docs.example.test/editor",
      expected: "Saved text stays after two reloads.",
      actual: "Saved text was missing.",
      steps: "Save a document and reload twice.",
    },
    fixResult: { status: "fixed", evidenceId: "native-check-evidence" },
    vanillaResult:
      "fixed: Saved text stayed after two reloads.\nTwo fresh document loads retained the saved text.",
  });
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 960 });
    await page.goto(`${app.origin}/#run/${native.id}`);
    await page
      .getByRole("heading", { name: "Fix check", exact: true })
      .waitFor();
    await page
      .getByText("Saved text stays after two reloads.", { exact: true })
      .waitFor();
    assert.equal(
      await page
        .getByText("Replays the saved test without model calls.", {
          exact: true,
        })
        .count(),
      0,
    );
    await audit(`native-fix-check-${width}`);
  }
  assert.deepEqual(errors, []);
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command: "node test/bugs-home-browser.ts",
        states: [
          "empty",
          "ready",
          "running",
          "completed",
          "failed",
          "populated",
          "four severity levels and configured workflow labels",
          "native fix check",
        ],
        reports: reports.length,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
