import { checkPage } from "./ui-audit.ts";
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import "node:child_process";
import "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-history-browser-"));
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch();
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Docs", origin: "https://docs.example.test" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      mode: "first",
      projectId: project.id,
      name: "Docs reader",
      task: "Read the docs",
      maxCostCents: 500,
    }),
  );
  const run = await app.runner.startRun(agent.id);
  app.store.update("run", run.id, { state: "completed" });
  const suspected = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Saved document loses text",
    severity: "medium",
    surface: "/editor/one",
    expected: "The saved text stays after reload",
    actual: "The second paragraph is missing",
    basis: "Observed user workflow; not independently verified",
    steps: "Enter two paragraphs, save, and reload",
    evidenceIds: [],
    status: "suspected",
    fingerprint: "suspected-fixture",
  });
  const original = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Checkout selector has no name",
    severity: "medium",
    surface: "/checkout",
    expected: "Selector has a name",
    actual: "The name is empty",
    basis: "Accessible control",
    steps: "Inspect the selector",
    assertion: { field: "body", operator: "contains", value: "Frontend" },
    evidenceIds: [],
    status: "confirmed",
    fingerprint: "fixture",
    verifiedAt: "2026-09-01T00:00:00.000Z",
    observedAt: "2026-09-01T00:00:00.000Z",
  });
  const again = await app.runner.startRun(agent.id);
  app.store.update("run", again.id, { state: "completed" });
  const repeated = app.store.insert("finding", {
    ...original,
    runId: again.id,
    title: "Unnamed Checkout control",
    status: "duplicate",
    duplicateOf: original.id,
    duplicateReason: "Same selector and missing name",
    observedAt: "2026-09-02T00:00:00.000Z",
  });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
  });
  const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
  const output = "test-results/evidence-first";
  await mkdir(output, { recursive: true });
  const reports: unknown[] = [];
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  // Check grouping while the save response is delayed.
  await page.route("**/api/findings/*/group", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });
  const saveGrouping = async (status: string) => {
    const saved = page.waitForResponse(
      (response) =>
        response.url() === `${app.origin}/api/findings/${repeated.id}/group` &&
        response.request().method() === "PUT",
    );
    await page
      .getByRole("button", { name: "Save grouping", exact: true })
      .click();
    assert.equal((await saved).status(), 200);
    await page
      .locator(".queue-facts")
      .getByText(status, { exact: true })
      .waitFor();
    const trigger = page.getByRole("button", {
      name: "Bug history and grouping",
      exact: true,
    });
    if ((await trigger.getAttribute("aria-expanded")) !== "true")
      await trigger.click();
    await page
      .getByRole("combobox", { name: "Original bug", exact: true })
      .waitFor();
  };
  await page.goto(`${app.origin}/#findings`);
  await page
    .getByRole("button", { name: "Needs review 2", exact: true })
    .waitFor();
  assert.equal(await page.locator(".bug-feed-item").count(), 2);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 960 });
    await page.goto(`${app.origin}/#run/${run.id}`);
    await page
      .getByRole("button", {
        name: "1 observation awaiting verification",
        exact: true,
      })
      .click();
    await page
      .getByRole("link", { name: suspected.title, exact: true })
      .waitFor();
    await page
      .locator(".finding-summary")
      .filter({ hasText: suspected.title })
      .getByText("Suspected", { exact: true })
      .waitFor();
    await page
      .getByRole("link", { name: suspected.title, exact: true })
      .click();
    await page.getByText(suspected.expected, { exact: true }).waitFor();
    await page.getByText(suspected.actual, { exact: true }).waitFor();
    await page.getByText(suspected.steps, { exact: true }).waitFor();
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
    reports.push({ width, ...report });
    await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
    await page.screenshot({
      path: `${output}/detail-${width}.png`,
      fullPage: true,
    });
    assert.deepEqual(report.findings, [], `Bug detail at ${width}px`);
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      ),
      false,
    );
  }
  const savedReport = await page.request.get(
    `${app.origin}/api/findings/${suspected.id}/report`,
  );
  assert.equal((await savedReport.json()).finding.status, "suspected");
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(`${app.origin}/#findings`);
  await page
    .getByRole("heading", { name: original.title, exact: true })
    .waitFor();
  await page.goto(`${app.origin}/#finding/${original.id}`);
  // The failure and reproduction precede repair and queue administration.
  await page.getByText(original.actual, { exact: true }).waitFor();
  assert(
    await page
      .getByText(original.actual, { exact: true })
      .evaluate((element) => {
        const controls = document.querySelector(".queue-controls")!;
        return Boolean(
          element.compareDocumentPosition(controls) &
          Node.DOCUMENT_POSITION_FOLLOWING,
        );
      }),
  );
  assert.equal(
    await page.getByLabel("Reason for closing or reopening").count(),
    0,
  );
  await page.getByRole("button", { name: "Manage bug", exact: true }).click();
  let writes = 0;
  // Queue-write fixture: first save fails, then succeeds. Production transition
  // rules remain covered by the existing finding queue database tests.
  await page.route(`**/api/findings/${original.id}/queue`, async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    writes++;
    const body = route.request().postDataJSON();
    assert.equal(body.state, "invalid");
    assert.equal(body.reason, "This is expected behavior.");
    if (writes === 1)
      return route.fulfill({
        status: 409,
        json: { error: "The bug changed. Try again." },
      });
    app.store.update("finding", original.id, {
      queueState: body.state,
      closeReason: body.reason,
    });
    await route.fulfill({ json: {} });
  });
  const chooseState = async (name: string) => {
    await page
      .getByRole("combobox", { name: "Finding state", exact: true })
      .click();
    await page.getByRole("option", { name, exact: true }).click();
  };
  await chooseState("Invalid");
  const transition = page.getByRole("dialog", {
    name: "Move to Invalid",
    exact: true,
  });
  await transition.waitFor();
  assert(
    await transition
      .getByRole("button", { name: "Move bug", exact: true })
      .isDisabled(),
  );
  await transition.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(writes, 0);
  await chooseState("Invalid");
  await transition
    .getByRole("textbox", { name: "Reason", exact: true })
    .fill("This is expected behavior.");
  await transition
    .getByRole("button", { name: "Move bug", exact: true })
    .click();
  await transition
    .getByRole("alert")
    .filter({ hasText: "The bug changed. Try again." })
    .waitFor();
  assert.equal(
    await transition
      .getByRole("textbox", { name: "Reason", exact: true })
      .inputValue(),
    "This is expected behavior.",
  );
  await transition
    .getByRole("button", { name: "Move bug", exact: true })
    .click();
  await transition.waitFor({ state: "hidden" });
  assert.equal(writes, 2);
  await chooseState("Triage");
  await page
    .getByRole("dialog", { name: "Move to Triage", exact: true })
    .waitFor();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await mkdir("artifacts/repair/ui", { recursive: true });
  await page.screenshot({
    path: "artifacts/repair/ui/evidence-first.png",
    fullPage: true,
  });
  app.store.update("finding", original.id, {
    queueState: "triage",
    closeReason: undefined,
  });
  await page.unroute(`**/api/findings/${original.id}/queue`);
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command: "node test/finding-history-browser.ts",
        syntheticQueueWrites: writes,
        verified: [
          "evidence before administration",
          "cancel without a write",
          "retain reason after failed save",
          "retry",
          "reopen reason dialog",
        ],
        reports: reports.length,
      },
      null,
      2,
    ),
  );

  await page
    .getByRole("button", { name: "Bug history and grouping", exact: true })
    .click();
  const history = page.locator(".run-disclosure").filter({
    has: page.getByRole("button", {
      name: "Bug history and grouping",
      exact: true,
    }),
  });
  await history
    .getByRole("link", { name: repeated.title, exact: true })
    .click();
  await page.waitForURL(`**/#finding/${repeated.id}`);
  // The hash changes before the new finding finishes loading.
  await page
    .getByRole("heading", { name: repeated.title, exact: true })
    .waitFor();
  await page
    .getByRole("button", { name: "Bug history and grouping", exact: true })
    .click();
  await page
    .getByRole("link", { name: "the original bug", exact: true })
    .waitFor();
  await page
    .getByRole("combobox", { name: "Original bug", exact: true })
    .click();
  await page
    .getByRole("option", { name: "Keep as a separate bug", exact: true })
    .click();
  await page
    .getByRole("textbox", { name: "Grouping reason", exact: true })
    .fill("This control has a different expected behavior.");
  await saveGrouping("Confirmed");
  assert.equal(app.store.get("finding", repeated.id).status, "confirmed");
  assert(
    app.store
      .forRun("event", again.id)
      .some((e) => e.message.includes("different expected behavior")),
  );
  await page
    .getByRole("combobox", { name: "Original bug", exact: true })
    .click();
  await page
    .getByRole("option", {
      name: `${original.title} · ${original.surface}`,
      exact: true,
    })
    .click();
  await page
    .getByRole("textbox", { name: "Grouping reason", exact: true })
    .fill("Review confirms the same control and failure.");
  await saveGrouping("Duplicate");
  await page
    .getByRole("link", { name: "the original bug", exact: true })
    .waitFor();
  assert.equal(app.store.get("finding", repeated.id).duplicateOf, original.id);
  await page.setViewportSize({ width: 390, height: 844 });
  assert(
    await page
      .getByRole("button", { name: "Bug history and grouping", exact: true })
      .isVisible(),
  );
  assert(
    await page
      .getByRole("combobox", { name: "Original bug", exact: true })
      .isVisible(),
  );
  await page
    .getByRole("navigation", { name: "Mobile navigation" })
    .waitFor({ state: "visible" });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await mkdir("test-results", { recursive: true });
  await page.screenshot({
    path: "test-results/finding-history-mobile.png",
    fullPage: true,
  });
  await page.goto(`${app.origin}/#run/${again.id}`);
  await page
    .getByRole("button", { name: "Known bugs observed again", exact: true })
    .click();
  await page.getByRole("link", { name: repeated.title, exact: true }).waitFor();
  assert.equal(await page.locator(".finding-summary").count(), 0);
  await page.route("**/api/state*", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...(await response.json()), hosted: true } });
  });
  let linearConnected = false;
  await page.route("**/api/integrations/linear", (route) =>
    route.fulfill({ json: { connected: linearConnected } }),
  );
  await page.route(`**/api/findings/${original.id}/linear`, (route) =>
    route.fulfill({ json: null }),
  );
  await page.route("**/api/integrations/linear/teams", (route) =>
    route.fulfill({
      json: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          name: "Docs",
          key: "DOC",
        },
      ],
    }),
  );
  await page.route("**/api/integrations/linear/issues?*", (route) =>
    route.fulfill({ json: [] }),
  );
  await page.route("**/api/integrations/linear/start?*", (route) => {
    assert.equal(
      new URL(route.request().url()).searchParams.get("findingId"),
      original.id,
    );
    linearConnected = true;
    return route.fulfill({
      status: 302,
      headers: {
        location: `${app.origin}/?linear=connected&findingId=${original.id}#finding/${original.id}`,
      },
    });
  });
  await page.goto(`${app.origin}/#finding/${original.id}`);
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await page.getByRole("button", { name: "Linear issue", exact: true }).click();
  await page.getByLabel("Search issues").waitFor();
  await page.getByText("Team: Docs").waitFor();
  assert.equal(
    await page.getByRole("combobox", { name: "Team for a new issue" }).count(),
    0,
  );
  assert.equal(new URL(page.url()).hash, `#finding/${original.id}`);
  await page.getByRole("button", { name: "Close Linear issue" }).click();
  let githubConnected = false;
  let githubStarts = 0;
  await page.route("**/api/deployments/github", (route) =>
    route.fulfill({
      json: {
        configured: true,
        installations: githubConnected
          ? [{ installation_id: 12, account_login: "example" }]
          : [],
        rules: [],
      },
    }),
  );
  await page.route("**/api/integrations/github/start?*", (route) => {
    assert.equal(
      new URL(route.request().url()).searchParams.get("agentId"),
      agent.id,
    );
    githubStarts++;
    githubConnected = true;
    return route.fulfill({
      status: 302,
      headers: {
        location: `${app.origin}/?github=connected&agentId=${agent.id}#agent/${agent.id}`,
      },
    });
  });
  await page.route("**/api/deployments/github/repositories?*", (route) =>
    route.fulfill({
      json: {
        repositories: [{ id: 34, full_name: "example/docs" }],
        hasMore: false,
      },
    }),
  );
  await page.goto(`${app.origin}/#agent/${agent.id}`);
  await page.getByRole("button", { name: "Run after deployment" }).click();
  await page.getByText("Repository: example/docs").waitFor();
  assert.equal(githubStarts, 1);
  assert.equal(
    await page.locator("#deployment-dialog .chat-destination").count(),
    1,
  );
  await page.getByText("Agent: Docs reader").waitFor();
  assert.equal(
    await page.getByRole("combobox", { name: "Repository" }).count(),
    0,
  );
  assert.match(
    await page
      .getByRole("combobox", { name: "Maximum runs per 24 hours" })
      .innerText(),
    /1 run/,
  );
  await page
    .getByRole("button", { name: "Close GitHub deployment runs" })
    .click();
  await page.getByRole("button", { name: "Run after deployment" }).click();
  await page.getByText("Repository: example/docs").waitFor();
  assert.equal(githubStarts, 1);
  await page
    .getByRole("button", { name: "Close GitHub deployment runs" })
    .click();
  app.store.insert(
    "agent",
    agentSchema.parse({
      mode: "first",
      projectId: project.id,
      name: "Second reader",
      task: "Read the second page",
      maxCostCents: 500,
    }),
  );
  await page.goto(
    `${app.origin}/?github=connected&agentId=${agent.id}#agent/${agent.id}`,
  );
  await page.getByText("Repository: example/docs").waitFor();
  assert.match(
    await page.getByRole("combobox", { name: "Agent" }).innerText(),
    /Docs reader/,
  );
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  assert.deepEqual(errors, []);
  console.log(
    "Finding history, grouping, direct links and mobile checks passed.",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
