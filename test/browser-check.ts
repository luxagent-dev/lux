import { checkPage } from "./ui-audit.ts";
import { chromium, type Locator } from "playwright";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import "node:child_process";
import "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createLux } from "./local-server.ts";
import { isDefaultScope } from "../src/scope.ts";
import { projectSchema } from "../src/domain.ts";
import { seedRunState } from "./run-fixture.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-ui-"));
process.env.OPENAI_API_KEY = "local-test-not-real";
const app = await createLux({ directory, port: 0, worker: false }),
  browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
  });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: app.origin,
  });
  const errors: string[] = [];
  const refreshVisiblePage = () =>
    page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const waitForMotion = () =>
    page.waitForFunction(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      return document
        .getAnimations()
        .filter((animation) =>
          Number.isFinite(
            Number(animation.effect?.getComputedTiming().iterations),
          ),
        )
        .every((animation) => animation.playState === "finished");
    });
  const choose = async (control: Locator, option: string) => {
    await waitForMotion();
    await control.click();
    await waitForMotion();
    await page.getByRole("option", { name: option, exact: true }).click();
  };
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(app.origin + "/#agents");
  assert.equal(await page.locator("html").getAttribute("data-mode"), "dark");
  // An empty workspace has one place to start: the test box and its manual setup.
  await page
    .getByRole("region", { name: "Start a test from context" })
    .getByRole("button", { name: "Set up manually", exact: true })
    .waitFor();
  assert.equal(
    await page.getByRole("heading", { name: "No agents" }).count(),
    0,
  );
  assert.equal(
    await page
      .getByRole("button", { name: "Create agent", exact: true })
      .count(),
    0,
  );
  const brand = page.getByRole("button", { name: "Lux home", exact: true });
  await brand.waitFor();
  await brand
    .locator("img")
    .evaluate((image: HTMLImageElement) => image.decode());
  assert(
    await brand
      .locator("img")
      .evaluate(
        (image: HTMLImageElement) => image.complete && image.naturalWidth > 0,
      ),
  );
  assert.equal(
    await page.locator('link[rel="icon"]').getAttribute("href"),
    "/logo.png",
  );
  const checkSidebarTooltip = async (state: string) => {
    const trigger = page.getByRole("button", {
      name: state === "collapsed" ? "Expand sidebar" : "Collapse sidebar",
      exact: true,
    });
    await page.getByRole("heading", { name: "Agents", exact: true }).click();
    await waitForMotion();
    await page.keyboard.press("Tab");
    await trigger.focus();
    const tooltip = page.getByRole("tooltip", {
      name: "Toggle sidebar",
      exact: true,
    });
    await tooltip.waitFor({ state: "visible" });
    await waitForMotion();
    assert.deepEqual(
      await tooltip.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const clipped: string[] = [];
        for (
          let parent = element.parentElement;
          parent;
          parent = parent.parentElement
        ) {
          const style = getComputedStyle(parent);
          const bounds = parent.getBoundingClientRect();
          if (
            (/hidden|clip|auto|scroll/.test(style.overflowX) &&
              (box.left < bounds.left || box.right > bounds.right)) ||
            (/hidden|clip|auto|scroll/.test(style.overflowY) &&
              (box.top < bounds.top || box.bottom > bounds.bottom))
          )
            clipped.push(parent.tagName);
        }
        if (
          box.left < 0 ||
          box.right > innerWidth ||
          box.top < 0 ||
          box.bottom > innerHeight
        )
          clipped.push("viewport");
        return clipped;
      }),
      [],
      `Sidebar tooltip is clipped when ${state}`,
    );
    await mkdir("artifacts/repair/ui", { recursive: true });
    await page.screenshot({
      path: `artifacts/repair/ui/sidebar-tooltip-${state}.png`,
    });
    await page.mouse.move(500, 100);
    await page.getByRole("heading", { name: "Agents", exact: true }).click();
    await trigger.hover();
    await tooltip.waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await tooltip.waitFor({ state: "hidden" });
  };
  await page
    .getByRole("button", { name: "Collapse sidebar", exact: true })
    .click();
  assert(await brand.isVisible());
  assert(await brand.locator(".app-brand-label").isHidden());
  assert(await brand.locator("img").isVisible());
  await checkSidebarTooltip("collapsed");
  await page.screenshot({
    path: "/tmp/lux-logo-collapsed.png",
    animations: "disabled",
  });
  await page
    .getByRole("button", { name: "Expand sidebar", exact: true })
    .click();
  await brand.locator(".app-brand-label").waitFor({ state: "visible" });
  await checkSidebarTooltip("expanded");
  await page.screenshot({
    path: "/tmp/lux-logo-expanded.png",
    animations: "disabled",
  });
  assert(await page.getByText("Your workspace", { exact: true }).isHidden());
  assert(
    await page.getByText("API key configured", { exact: true }).isHidden(),
  );
  await page.locator("#new-agent").click();
  await page
    .getByLabel("Projected cost limit (USD)")
    .waitFor({ state: "visible" });
  assert(await page.getByLabel("Agent name").isHidden());
  assert(await page.getByLabel("Run frequency").isHidden());
  const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
  const setupReports: unknown[] = [];
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 960 });
    await page.waitForFunction(() =>
      document
        .getAnimations()
        .every(
          (a) =>
            a.playState === "finished" ||
            a.effect?.getComputedTiming().iterations === Infinity,
        ),
    );
    await page.screenshot({ path: `test-results/simple-setup-${width}.png` });
    const report = await checkPage(page, policy);
    setupReports.push({ width, ...report });
    await writeFile(
      "test-results/simple-setup-report.json",
      JSON.stringify(setupReports, null, 2),
    );
    assert.deepEqual(report.findings, [], `Simple setup at ${width}px`);
  }
  await page.getByRole("button", { name: "More options", exact: true }).click();
  assert.equal(await page.locator("#f-task").inputValue(), "Find any bug.");
  await page.screenshot({
    path: "/tmp/lux-default-start-desktop.png",
    animations: "disabled",
  });
  assert.equal(await page.locator("#f-projectName").isVisible(), false);
  assert.equal(await page.locator("#f-projectNotes").isVisible(), false);
  await page.getByRole("button", { name: /^Agent options/ }).click();
  const findingLimit = page.getByLabel("Maximum findings");
  assert(await findingLimit.isVisible());
  assert(await findingLimit.isVisible());
  await findingLimit.fill("7");
  assert.equal(await findingLimit.inputValue(), "7");
  await findingLimit.fill("");
  await page.getByLabel("User role").fill("   ");
  await page.getByLabel("Time limit (minutes)").fill("");
  await page.getByLabel("Action limit").fill("");
  await page.getByLabel("Projected cost limit (USD)").fill("0.25");
  await findingLimit.fill("1");
  await page.getByRole("button", { name: /^Agent options/ }).click();
  await page.getByLabel("Application URL").fill("https://example.test");
  await page.getByLabel("Agent name").fill("Login and session behavior");
  await page
    .locator("#editor")
    .getByLabel("What should Lux test?")
    .fill("Test login. Invalid credentials must return HTTP 401.");
  const scopeToggle = page.getByRole("button", { name: /^Limit test scope/ });
  assert.equal(await scopeToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await page.getByLabel("Request path").count(), 0);
  await scopeToggle.click();
  // Wait for the opening panel to stop moving the button.
  await waitForMotion();
  await page.getByRole("button", { name: "Add scope rule" }).click();
  assert(await page.locator("#scope-error").isHidden());
  await page.getByLabel("Request path").fill("");
  await scopeToggle.click();
  await page.locator("#save-editor").click();
  assert(await page.locator("#scope-error").isVisible());
  assert.equal(
    await page.locator("#scope-fields").getAttribute("aria-invalid"),
    "true",
  );
  await page.getByLabel("Request path").fill("invalid");
  await scopeToggle.click();
  await page.locator("#save-editor").click();
  await page.locator("#scope-error").waitFor({ state: "visible" });
  assert(await page.getByLabel("Request path").isVisible());
  await page.getByLabel("Request path").fill("/login");
  assert(await page.locator("#scope-error").isHidden());
  assert(await page.getByLabel("Scope purpose").isHidden());
  await page
    .locator(".scope-options")
    .getByRole("button", { name: "Options", exact: true })
    .click();
  await choose(page.getByLabel("Scope purpose"), "Support");
  await page.locator("#save-editor").click();
  await page.locator("#scope-error").waitFor({ state: "visible" });
  await choose(page.getByLabel("Scope purpose"), "Test");
  const firstRule = page.locator(".scope-row").first();
  await choose(firstRule.getByLabel("Request method"), "GET");
  await firstRule.getByLabel("Request path").fill("/login");
  for (const path of ["/api/login", "/api/correct/login"]) {
    await page.getByRole("button", { name: "Add scope rule" }).click();
    const rule = page.locator(".scope-row").last();
    await choose(rule.getByLabel("Request method"), "POST");
    await rule.getByLabel("Request path").fill(path);
    await rule.getByRole("button", { name: "Options", exact: true }).click();
    await choose(rule.getByLabel("Write effect"), "Session");
  }
  assert(
    await page
      .locator('label[for="f-projectOrigin"]')
      .evaluate((element) => element.textContent?.includes("Required")),
  );
  await page
    .getByRole("button", { name: "Start testing", exact: true })
    .click();
  await page.getByRole("button", { name: "Pause", exact: true }).waitFor();
  assert.equal(app.store.list("agent")[0]!.intervalMinutes, 0);
  assert.equal(app.store.list("agent")[0]!.maxCostCents, 25);
  assert.equal(app.store.list("run").length, 1);
  assert(await page.locator("#preflight-dialog").isHidden());
  app.store.remove("run", app.store.list("run")[0]!.id);
  await page.goto(`${app.origin}/#agent/${app.store.list("agent")[0]!.id}`);
  delete process.env.OPENAI_API_KEY;
  await page.getByRole("button", { name: "Run now", exact: true }).click();
  await page.locator("#preflight-dialog").waitFor({ state: "visible" });
  assert(
    await page
      .getByRole("button", { name: "Start run", exact: true })
      .isDisabled(),
  );
  assert.equal(app.store.list("run").length, 0);
  await page
    .locator("#preflight-dialog")
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  process.env.OPENAI_API_KEY = "local-test-not-real";
  await page.goto(app.origin + "/#agents");
  await page
    .getByRole("button", {
      name: "Edit Login and session behavior",
      exact: true,
    })
    .click();
  await page.getByRole("button", { name: /^Agent options/ }).click();
  await choose(page.getByLabel("Run frequency"), "Hourly");
  await page.getByRole("button", { name: /^Limit test scope/ }).click();
  await page
    .getByLabel("Additional approved origins")
    .fill("https://api.example.test\nhttps://login.example.test");
  await page.getByRole("button", { name: /^Limit test scope/ }).click();
  await page.getByLabel("Time limit (minutes)").fill("1440");
  assert.equal(
    await page.getByLabel("Maximum scheduled runs per month").inputValue(),
    "744",
  );
  await choose(page.getByLabel("Run frequency"), "Cron expression");
  await page.getByLabel("Cron expression (five fields)").fill("0 9 * * 1-5 x4");
  await page.getByLabel("Time zone").fill("America/New_York");
  await page.getByLabel("Stop after this many scheduled runs").fill("4");
  await page.getByText("Next planned runs:", { exact: false }).waitFor();
  await page
    .getByRole("checkbox", { name: "Stop after an issue report" })
    .check();
  await page.getByRole("checkbox", { name: "Failed runs" }).check();
  await page.getByRole("checkbox", { name: "Schedule completion" }).check();
  await page.locator("#f-cronExpression").scrollIntoViewIfNeeded();
  await page.screenshot({
    path: "/tmp/lux-finite-schedule-preview.png",
    animations: "disabled",
  });
  await page
    .getByRole("checkbox", { name: "Stop after an issue report" })
    .uncheck();
  await page.getByRole("checkbox", { name: "Failed runs" }).uncheck();
  await page.getByRole("checkbox", { name: "Schedule completion" }).uncheck();
  await page.getByLabel("Stop after this many scheduled runs").fill("");
  await choose(page.getByLabel("Run frequency"), "Custom interval");
  assert.equal(
    await page.getByLabel("Minimum interval (minutes)").inputValue(),
    "120",
  );
  assert.equal(
    await page.getByLabel("Maximum scheduled runs per month").inputValue(),
    "30",
  );
  await page.getByText("Choose days and times", { exact: true }).click();
  assert.equal(
    await page.getByRole("checkbox", { name: "Sunday", exact: true }).count(),
    1,
  );
  assert.equal(
    await page.locator(".schedule-days").getByRole("checkbox").count(),
    7,
  );
  await page.getByLabel("Time limit (minutes)").fill("0");
  await page.getByRole("button", { name: /^Agent options/ }).click();
  await waitForMotion();
  await page.getByLabel("Time limit (minutes)").waitFor({ state: "hidden" });
  await page.locator("#save-editor").click();
  await page.getByLabel("Time limit (minutes)").waitFor({ state: "visible" });
  assert.equal(
    await page
      .getByRole("button", { name: "Schedule agent", exact: true })
      .count(),
    0,
  );
  await waitForMotion();
  assert(
    await page
      .getByLabel("Time limit (minutes)")
      .evaluate((input) => input === document.activeElement),
    "The invalid field must receive focus after its section opens.",
  );
  await page.getByLabel("Time limit (minutes)").fill("1440");
  await page.getByLabel("Minimum interval (minutes)").fill("120");
  await page
    .getByRole("checkbox", { name: "Sunday", exact: true })
    .last()
    .uncheck();
  await page.getByLabel("Start time (UTC)").fill("09:00");
  await page.getByLabel("End time (UTC)").fill("17:00");
  await page.getByLabel("Maximum scheduled runs per month").fill("12");
  await page.locator("#save-editor").click();
  await page
    .getByRole("button", { name: "Schedule agent", exact: true })
    .waitFor();
  await page
    .getByRole("button", { name: "Schedule agent", exact: true })
    .click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  await page.getByText("Login and session behavior", { exact: true }).waitFor();
  assert.equal(app.store.list("project")[0]!.name, "https://example.test");
  const savedAgent = app.store.list("agent")[0]!;
  assert.equal(savedAgent.maxFindings, 1);
  assert.equal(savedAgent.role, "Customer");
  assert.equal(savedAgent.maxMinutes, 1440);
  assert.deepEqual(savedAgent.additionalOrigins, [
    "https://api.example.test",
    "https://login.example.test",
  ]);
  assert.equal(savedAgent.maxActions, 1000);
  assert.equal(savedAgent.rules[0]!.effect, "resource");
  assert.equal(savedAgent.rules[1]!.effect, "session");
  assert.equal(savedAgent.intervalMinutes, 120);
  assert.deepEqual(savedAgent.scheduleWindow, {
    days: [1, 2, 3, 4, 5, 6],
    start: "09:00",
    end: "17:00",
    maxRunsPerMonth: 12,
  });
  await page
    .getByRole("button", {
      name: "Edit Login and session behavior",
      exact: true,
    })
    .click();
  await page.getByRole("button", { name: /^Agent options/ }).click();
  assert(await findingLimit.isVisible());
  assert(await findingLimit.isVisible());
  await findingLimit.fill("7");
  assert.equal(
    await page.getByLabel("Minimum interval (minutes)").inputValue(),
    "120",
  );
  await page.getByText("Choose days and times", { exact: true }).click();
  assert.equal(
    await page
      .getByRole("checkbox", { name: "Sunday", exact: true })
      .last()
      .isChecked(),
    false,
  );
  assert.equal(await page.getByLabel("End time (UTC)").inputValue(), "17:00");
  await mkdir("test-results", { recursive: true });
  await page
    .getByLabel("Maximum scheduled runs per month")
    .scrollIntoViewIfNeeded();
  await page.screenshot({
    path: "test-results/schedule-editor.png",
    fullPage: true,
    animations: "disabled",
  });
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  assert.equal(app.store.get("agent", savedAgent.id).maxFindings, 7);
  await page
    .getByRole("button", {
      name: "Edit Login and session behavior",
      exact: true,
    })
    .click();
  await page.getByRole("button", { name: /^Agent options/ }).click();
  assert(await findingLimit.isVisible());
  assert.equal(await findingLimit.inputValue(), "7");
  await findingLimit.fill("1");
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  assert.equal(app.store.get("agent", savedAgent.id).maxFindings, 1);
  await page
    .getByRole("button", {
      name: "Edit Login and session behavior",
      exact: true,
    })
    .click();
  await page.getByRole("button", { name: /^Agent options/ }).click();
  await choose(page.getByLabel("Run frequency"), "Manual");
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  assert.equal(app.store.get("agent", savedAgent.id).intervalMinutes, 0);
  assert.deepEqual(
    app.store.get("agent", savedAgent.id).scheduleWindow,
    savedAgent.scheduleWindow,
  );
  let releaseCheck!: () => void;
  const checkGate = new Promise<void>((resolve) => {
    releaseCheck = resolve;
  });
  let releaseStart!: () => void;
  const startGate = new Promise<void>((resolve) => {
    releaseStart = resolve;
  });
  await page.route("**/api/agents/*/runs", async (route) => {
    await startGate;
    await route.continue();
  });
  await page.route("**/api/agents/*/preflight", async (route) => {
    await checkGate;
    const response = await route.fetch();
    const result = await response.json();
    await route.fulfill({
      json: {
        ...result,
        ready: true,
        checks: result.checks.map((check: object) => ({
          ...check,
          status:
            "label" in check && check.label === "Target access"
              ? "warning"
              : "pass",
        })),
      },
    });
  });
  await page
    .getByRole("button", { name: "Run now", exact: true })
    .evaluate((button) => {
      (button as HTMLButtonElement).click();
      (button as HTMLButtonElement).click();
    });
  await page.getByRole("button", { name: "Checking…", exact: true }).waitFor();
  assert(
    await page
      .getByRole("button", { name: "Checking…", exact: true })
      .isDisabled(),
  );
  releaseCheck();
  await page.getByRole("button", { name: "Starting…", exact: true }).waitFor();
  releaseStart();
  await page.getByRole("button", { name: "Pause", exact: true }).waitFor();
  for (const tab of ["Activity", "Evidence", "Details", "Overview"]) {
    if (tab === "Details")
      await page
        .getByRole("button", { name: "Run details", exact: true })
        .click();
    else {
      if (tab === "Evidence")
        await page.getByRole("tab", { name: "Activity", exact: true }).click();
      await page
        .getByRole("tab", {
          name: tab === "Overview" ? "Findings" : tab,
          exact: true,
        })
        .click();
    }
    assert(
      await page
        .getByRole("button", { name: "Pause", exact: true })
        .isVisible(),
    );
    assert(
      await page.getByRole("button", { name: "More", exact: true }).isVisible(),
    );
    assert(
      await page
        .getByRole("button", { name: "Stop and clean up", exact: true })
        .isVisible(),
    );
  }
  assert(await page.locator("#preflight-dialog").isHidden());
  assert(await page.locator(".run-progress").isVisible());
  assert.equal(await page.locator(".result-summary").count(), 0);

  const activityRunId = app.store.list("run")[0]!.id;
  app.store.insert("event", {
    runId: activityRunId,
    message: "Added to test plan: Login and session persistence",
    details: {
      tool: "coverage",
      phase: "explore",
      outcome: "recorded",
      description:
        "Check login, reload, and logout. <script>throw new Error()</script>",
      coverageStatus: "planned",
      evidenceIds: [],
    },
  });
  app.store.event(activityRunId, "coverage completed.");
  for (const action of ["navigate", "inspect"]) {
    app.store.insert("event", {
      runId: activityRunId,
      message: `Browser action (${action}) /login recorded.`,
      details: {
        tool: "browser",
        phase: "explore",
        outcome: "recorded",
        evidenceIds: [],
      },
    });
  }
  await page
    .locator(".run-progress")
    .getByText("Inspected /login", { exact: true })
    .waitFor();
  await page
    .locator(".run-progress")
    .getByRole("button", { name: /Earlier activity/ })
    .click();
  await page
    .locator(".run-progress")
    .getByText("Opened /login", { exact: true })
    .waitFor();
  await page.getByRole("tab", { name: "Activity", exact: true }).click();
  const actionGroup = page.getByRole("button", {
    name: /2 browser and network actions/,
  });
  await actionGroup.waitFor();
  assert(await page.getByText("Opened /login").isHidden());
  await actionGroup.click();
  assert(await page.getByText("Opened /login").isVisible());
  const activity = page
    .locator(".event")
    .filter({ hasText: "Added to test plan: Login and session persistence" });
  await activity.waitFor();
  const disclosure = activity.getByRole("button", {
    name: "Details",
    exact: true,
  });
  assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
  await disclosure.focus();
  await page.keyboard.press("Enter");
  await activity
    .getByText("This is a planned check, not a completed test.")
    .waitFor();
  assert(
    await activity.getByText("No evidence attached to this event.").isVisible(),
  );
  assert(await page.getByText("Test plan updated (legacy event).").isVisible());
  await activity
    .getByRole("button", { name: "Technical details", exact: true })
    .click();
  assert((await activity.locator("pre").textContent())!.includes("coverage"));
  app.store.event(activityRunId, "New event during polling.");
  await page.getByText("New event during polling.").waitFor();
  assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
  await page.setViewportSize({ width: 390, height: 844 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await page.screenshot({
    path: "/tmp/lux-event-details-mobile.png",
    fullPage: true,
    animations: "disabled",
  });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.screenshot({
    path: "/tmp/lux-event-details-desktop.png",
    fullPage: true,
    animations: "disabled",
  });
  await page.getByRole("tab", { name: "Findings", exact: true }).click();
  assert.equal(app.store.list("run").length, 1);
  await page.unroute("**/api/agents/*/preflight");
  await page
    .getByRole("heading", { name: "Login and session behavior" })
    .waitFor();
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/control") && response.status() === 200,
    ),
    page.getByRole("button", { name: "Pause", exact: true }).click(),
  ]);
  const run = app.store.list("run")[0]!;
  await app.runner.step(run.id);
  await page.getByRole("button", { name: "Resume", exact: true }).waitFor();
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/control") && response.status() === 200,
    ),
    page.getByRole("button", { name: "Resume", exact: true }).click(),
  ]);
  await page.getByRole("button", { name: "Pause", exact: true }).waitFor();
  await page
    .getByRole("button", { name: "Stop and clean up", exact: true })
    .click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(app.store.get("run", run.id).state, "queued");
  await page
    .getByRole("button", { name: "Stop and clean up", exact: true })
    .click();
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/control") && response.status() === 200,
    ),
    page.getByRole("button", { name: "Stop and clean up" }).click(),
  ]);
  await app.runner.step(run.id);
  await page
    .locator(".detail-head h2")
    .filter({ hasText: "Stopped" })
    .waitFor();
  await page.route(`**/api/runs/${run.id}`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        cost: {
          currency: "USD",
          status: "estimated",
          model: { estimatedMicros: 24800, payer: "customer" },
          worker: { estimatedMicros: 6171, payer: "lux", chargedMinutes: 12 },
          totalEstimatedMicros: 30971,
          tokens: { input: 100000, cachedInput: 40000, output: 10000 },
          modelUsage: [],
          workerAttempts: [],
          unknown: ["Provider bills do not identify individual Lux runs."],
          meteringUnknown: false,
          budgetMicros: 250000,
        },
      },
    });
  });
  await page.reload();
  await page
    .getByRole("button", { name: "Cost breakdown", exact: true })
    .click();
  await page.getByRole("heading", { name: "Run cost estimate" }).waitFor();
  assert(
    (await page.locator(".run-cost-card").innerText()).includes("$0.0310"),
  );
  await page.setViewportSize({ width: 320, height: 568 });
  await page.screenshot({ path: "test-results/run-cost-mobile.png" });
  assert(
    await page
      .locator(".run-cost-card")
      .evaluate(
        (card) =>
          card.scrollWidth <= card.clientWidth &&
          card.getBoundingClientRect().right <= innerWidth,
      ),
    "The run cost must fit on a narrow phone.",
  );
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.unroute(`**/api/runs/${run.id}`);
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        usage: {
          month: "2026-09",
          reservedMinutes: 0,
          usedMinutes: 12,
          monthlyMinutes: 300,
          remainingMinutes: 288,
          activeWorkers: 0,
          concurrentRuns: 2,
        },
      },
    });
  });
  await page.route("**/api/account/costs", (route) =>
    route.fulfill({
      json: {
        currency: "USD",
        modelEstimatedMicros: 24800,
        workerEstimatedMicros: 6171,
        monthly: {
          month: "2026-09",
          modelEstimatedMicros: 24800,
          workerEstimatedMicros: 6171,
          sandboxEstimatedMicros: 0,
        },
        bySource: {
          month: "2026-09",
          sources: [
            {
              source: "slack",
              runs: 1,
              modelEstimatedMicros: 24800,
              workerEstimatedMicros: 6171,
              sandboxEstimatedMicros: 0,
            },
          ],
        },
        alert: { thresholdCents: null, alertedMonth: null },
        unknownSessions: 0,
        pendingSessions: 0,
        unknownAttempts: 0,
        pendingAttempts: 0,
        reconciliations: [],
      },
    }),
  );
  const returnToRun = page.url();
  await page.goto(app.origin + "/#usage");
  await page.locator("[data-usage-ready]").waitFor();
  await page.getByRole("button", { name: /^Cost estimates/ }).click();
  assert((await page.locator(".cost-summary").innerText()).includes("$0.0248"));
  assert((await page.locator(".cost-sources").innerText()).includes("$0.0310"));
  await page.unroute("**/api/state");
  await page.unroute("**/api/account/costs");
  await page.goto(returnToRun);
  const cleanupCard = page.locator(".cleanup-disclosure");
  assert.equal(await cleanupCard.count(), 0);
  const resource = app.store.insert("resource", {
    runId: run.id,
    label: "Test account",
    method: "DELETE",
    url: "https://example.test/accounts/1",
    verifyUrl: "https://example.test/accounts/1",
    absentStatus: 404,
    identity: "customer",
    contextId: "test",
    phase: "explore",
    state: "pending",
  });
  await refreshVisiblePage();
  await cleanupCard.getByText(/Cleanup pending · 1 pending/).waitFor();
  const cleanupTrigger = page.getByRole("button", { name: /^Cleanup pending/ });
  if ((await cleanupTrigger.getAttribute("aria-expanded")) !== "true")
    await cleanupTrigger.click();
  app.store.update("resource", resource.id, { state: "failed" });
  await refreshVisiblePage();
  await cleanupCard.getByText(/Cleanup needs attention/).waitFor();
  app.store.update("resource", resource.id, { state: "complete" });
  await refreshVisiblePage();
  await cleanupCard.getByText(/Cleanup complete/).waitFor();
  assert.equal(
    await page
      .getByRole("button", { name: /^Cleanup complete/ })
      .getAttribute("aria-expanded"),
    "true",
  );
  await page.getByRole("button", { name: /^Cleanup complete/ }).click();
  await page.getByRole("button", { name: "Run details", exact: true }).click();
  await page.getByRole("button", { name: "Run details", exact: true }).focus();
  app.store.update("run", run.id, { cleanPasses: 3 });
  await refreshVisiblePage();
  await page
    .locator("#run-details dd")
    .getByText("3", { exact: true })
    .waitFor();
  assert(
    await page
      .getByRole("button", { name: "Run details", exact: true })
      .evaluate((el) => el === document.activeElement),
  );
  await page.getByRole("tab", { name: "Findings", exact: true }).click();
  assert(
    await page
      .getByRole("button", { name: "Run again", exact: true })
      .isHidden(),
  );
  assert(
    await page
      .getByRole("button", { name: "Edit and rerun", exact: true })
      .isHidden(),
  );
  // Saved test records check presentation without model calls or cloud resources.
  assert.equal(run.model, "gpt-6.2-sol");
  assert(run.prompts);
  assert(run.prompts?.explore.includes(run.snapshot.agent.task));
  app.store.update("agent", run.agentId, { task: "A later assignment" });
  await seedRunState(app.store, run.id, "completed");
  await page.reload();
  delete process.env.OPENAI_API_KEY;
  await page.route("**/api/agents/*/preflight", async (route) => {
    const response = await route.fetch();
    const result = await response.json();
    await route.fulfill({
      json: {
        ...result,
        ready: true,
        checks: result.checks.map((check: object) => ({
          ...check,
          status: "pass",
        })),
      },
    });
  });
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page
    .getByRole("menuitem", { name: "Edit and rerun", exact: true })
    .click();
  await page.getByRole("heading", { name: "Edit and rerun" }).waitFor();
  assert.equal(
    await page.locator("#f-task").inputValue(),
    run.snapshot.agent.task,
  );
  await page.locator("#f-task").fill("Test the edited saved assignment.");
  await page
    .getByRole("button", { name: "Save and run now", exact: true })
    .click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Pause", exact: true }).waitFor();
  assert.equal(
    app.store.get("agent", run.agentId).task,
    "Test the edited saved assignment.",
  );
  const editedRun = app.store.list("run").find((item) => item.id !== run.id)!;
  assert.equal(app.store.list("run").length, 2);
  assert.equal(
    editedRun.snapshot.agent.task,
    "Test the edited saved assignment.",
  );
  app.store.remove("run", editedRun.id);
  await page.unroute("**/api/agents/*/preflight");
  await page.goto(`${app.origin}/#run/${run.id}`);
  app.store.update("agent", run.agentId, { task: "A later assignment" });
  await page.getByRole("button", { name: "Run again", exact: true }).click();
  await page.locator("#preflight-dialog").waitFor({ state: "visible" });
  assert.equal(app.store.list("run").length, 1);
  await page
    .locator("#preflight-dialog")
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  process.env.OPENAI_API_KEY = "local-test-not-real";
  assert.equal(
    app.runner.instructions({ ...run, phase: "explore" }),
    run.prompts.explore,
  );
  const evidence = app.store.insert("evidence", {
    runId: run.id,
    phase: "verify",
    kind: "http",
    contextId: "test-browser",
    action: {
      method: "POST",
      url: "https://example.test/api/login",
      body: '{"email":"invalid@example.test","password":"[redacted]"}',
    },
    observation: {
      url: "https://example.test/api/login",
      status: 200,
      body: '<script>throw new Error("untrusted")</script>',
    },
  });
  app.store.insert("coverage", {
    runId: run.id,
    key: "POST /api/login",
    description: "Invalid credentials",
    status: "bug",
    evidenceIds: [evidence.id],
  });
  app.store.insert("coverage", {
    runId: run.id,
    key: "GET /login",
    description: "Login page",
    status: "planned",
    evidenceIds: [],
  });
  const control = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "http",
    contextId: "test-control",
    action: {
      method: "POST",
      url: "https://example.test/api/correct/login",
      body: '{"email":"invalid@example.test","password":"[redacted]"}',
    },
    observation: {
      url: "https://example.test/api/correct/login",
      status: 401,
      body: '{"error":"Invalid credentials"}',
    },
  });
  app.store.insert("coverage", {
    runId: run.id,
    key: "POST /api/correct/login",
    description: "Correct login rejection",
    status: "passed",
    evidenceIds: [control.id],
  });
  const screenshot = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "browser",
    contextId: "fixture",
    action: { action: "screenshot" },
    observation: {
      url: "https://example.test/login",
      screenshot: {
        mediaType: "image/jpeg",
        data: (await page.screenshot({ type: "jpeg", quality: 30 })).toString(
          "base64",
        ),
      },
    },
  });
  const reportFinding = app.store.insert("finding", {
    runId: run.id,
    projectId: run.snapshot.project.id,
    title: "Invalid login returns success",
    severity: "medium",
    surface: "/api/login",
    expected: "HTTP 401",
    actual: "HTTP 200",
    basis: "Invalid credentials must return HTTP 401.",
    steps: "Submit invalid credentials",
    evidenceIds: [evidence.id],
    assertion: { field: "status", operator: "equals", value: 401 },
    status: "confirmed",
    fingerprint: "browser-fixture",
    verification: "Fixture for presentation testing only",
  });
  const costPage = await browser.newPage();
  await costPage.clock.install({ time: new Date() });
  let costRequests = 0;
  let failState = false;
  await costPage.route("**/api/account/costs", (route) => {
    costRequests++;
    return route.fulfill({
      json: {
        currency: "USD",
        reconciliations: [],
        monthly: {
          month: "2026-09",
          modelEstimatedMicros: 0,
          workerEstimatedMicros: 0,
          sandboxEstimatedMicros: 0,
        },
        bySource: { month: "2026-09", sources: [] },
        alert: { thresholdCents: null, alertedMonth: null },
        modelEstimatedMicros: 0,
        workerEstimatedMicros: 0,
        unknownSessions: 0,
        pendingSessions: 0,
        unknownAttempts: 0,
        pendingAttempts: 0,
      },
    });
  });
  await costPage.route("**/api/state*", (route) =>
    failState
      ? route.fulfill({ status: 503, json: { error: "State unavailable." } })
      : route.continue(),
  );
  const costResponse = () =>
    costPage.waitForResponse((response) =>
      response.url().endsWith("/api/account/costs"),
    );
  const firstCost = costResponse();
  await costPage.goto(`${app.origin}/#usage`);
  await firstCost;
  assert.equal(costRequests, 1);
  const secondCost = costResponse();
  await costPage.clock.runFor(61000);
  await secondCost;
  assert.equal(costRequests, 2);
  const thirdCost = costResponse();
  const thirdState = costPage.waitForResponse((response) =>
    response.url().includes("/api/state"),
  );
  await costPage.clock.runFor(61000);
  await thirdCost;
  await thirdState;
  await costPage.clock.runFor(1000);
  assert.equal(
    costRequests,
    3,
    "The fallback timer must not repeat a recent cost request.",
  );
  failState = true;
  const fallbackCost = costResponse();
  await costPage.clock.runFor(60000);
  await fallbackCost;
  assert.equal(costRequests, 4, "Costs must refresh when state polling fails.");
  failState = false;
  await costPage.goto(`${app.origin}/#finding/${reportFinding.id}`);
  const previousCostRequests = costRequests;
  await costPage.clock.runFor(61000);
  assert.equal(
    costRequests,
    previousCostRequests,
    "Work screens must not poll account costs.",
  );
  await costPage.close();
  await page.reload();
  await page.getByRole("button", { name: /^Checks \(/ }).waitFor();
  const heading = await page
    .getByRole("button", { name: /^Checks \(/ })
    .elementHandle();
  assert(heading);
  const poll = page.waitForResponse((r) =>
    r.url().endsWith(`/api/runs/${run.id}`),
  );
  await refreshVisiblePage();
  await (await poll).finished();
  await page.waitForTimeout(100);
  assert(
    await heading.evaluate((element) => element.isConnected),
    "An unchanged detail refresh must preserve the controls",
  );
  assert.equal(await page.locator(".finding-summary").count(), 1);
  assert.equal(await page.locator(".result-summary").count(), 0);
  assert.equal(
    await page
      .getByRole("button", { name: /^Checks \(/ })
      .getAttribute("aria-expanded"),
    "false",
  );
  await page.getByRole("button", { name: /^Checks \(/ }).click();
  const check = page
    .locator(".check-disclosure")
    .filter({ hasText: "Correct login rejection" });
  await check.getByRole("button", { name: /Correct login rejection/ }).click();
  await check.getByRole("button", { name: /POST/ }).click();
  await check.locator(".facts").waitFor();
  assert((await check.innerText()).includes("HTTP 401"));
  assert(
    await check
      .getByRole("heading", { name: "Inputs", exact: true })
      .isHidden(),
  );
  assert.equal(await page.locator(".run-progress").count(), 0);
  assert(await page.getByText("Login page", { exact: true }).isVisible());

  assert(await page.getByText("gpt-6.2-sol", { exact: true }).isHidden());
  await page.getByRole("button", { name: "Run details", exact: true }).click();
  await page.getByText("gpt-6.2-sol", { exact: true }).waitFor();
  assert(
    await page.getByRole("heading", { name: "Task", exact: true }).isVisible(),
  );
  await page.getByRole("button", { name: "More", exact: true }).click();
  assert(
    await page
      .getByRole("button", { name: "Stop and clean up", exact: true })
      .isHidden(),
  );
  const exportPath = await page
    .getByRole("menuitem", { name: "Export", exact: true })
    .getAttribute("href");
  assert.equal((await page.request.get(app.origin + exportPath)).status(), 200);
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: "Findings", exact: true }).click();
  assert(
    !(await page
      .locator("#content")
      .innerText()
      .then((text) => text.includes("A later assignment"))),
  );
  assert.equal(
    await page
      .getByRole("link", { name: /Invalid login returns success/ })
      .getAttribute("href"),
    `#finding/${reportFinding.id}`,
  );
  await page
    .getByRole("link", { name: /Invalid login returns success/ })
    .click();
  await page
    .getByRole("link", { name: "Open full report", exact: true })
    .click();
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await page
    .getByRole("button", { name: "Copy bug report", exact: true })
    .click();
  assert(
    (await page.evaluate(() => navigator.clipboard.readText())).includes(
      "Invalid login returns success",
    ),
  );

  assert.equal(page.url(), `${app.origin}/#finding/${reportFinding.id}`);
  await page.getByText("Report attachments", { exact: true }).click();
  await page
    .getByRole("checkbox", { name: /^Network record.*\/api\/login/ })
    .check();
  await page.getByRole("checkbox", { name: /^Screenshot.*\/login/ }).check();
  await page
    .getByRole("button", { name: "Save attachments", exact: true })
    .click();
  await page.getByText("Attachments saved.", { exact: true }).waitFor();
  assert.deepEqual(
    app.store.get("finding", reportFinding.id).reportAttachments,
    [
      { evidenceId: evidence.id, kind: "network" },
      { evidenceId: screenshot.id, kind: "screenshot" },
    ],
  );
  const report = await (
    await page.request.get(
      `${app.origin}/api/findings/${reportFinding.id}/report`,
    )
  ).json();
  assert.equal(report.attachments.length, 2);
  assert.equal(report.attachments[1].mediaType, "image/jpeg");
  await mkdir("test-results", { recursive: true });
  await page.locator(".report-attachments").scrollIntoViewIfNeeded();
  await page.screenshot({
    path: "test-results/finding-attachments.png",
    fullPage: true,
    animations: "disabled",
  });
  assert.equal(report.attachments[0].body, undefined);
  await page.goto(app.origin + "/#findings");
  const findingLink = page.getByRole("link", {
    name: /Invalid login returns success/,
  });
  assert.equal(
    await findingLink.getAttribute("href"),
    `#finding/${reportFinding.id}`,
  );
  await findingLink.click();
  await page.getByText("Submit invalid credentials", { exact: true }).waitFor();
  await page
    .getByRole("button", { name: "All linked evidence", exact: true })
    .click();
  await page.locator(".trace-detail .facts").waitFor();
  await page.screenshot({
    path: "test-results/readable-evidence.png",
    fullPage: true,
    animations: "disabled",
  });
  await page
    .getByRole("button", { name: "Technical details", exact: true })
    .click();
  await page.getByRole("heading", { name: "Inputs", exact: true }).waitFor();
  assert.equal(page.url(), `${app.origin}/#finding/${reportFinding.id}`);
  assert.equal(await page.locator(".evidence-list > *").count(), 1);
  await page.reload();
  await page
    .getByRole("button", { name: "All linked evidence", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Technical details", exact: true })
    .click();
  await page.getByRole("heading", { name: "Inputs", exact: true }).waitFor();
  assert.equal(page.url(), `${app.origin}/#finding/${reportFinding.id}`);
  await page.goto(`${app.origin}/#run/${run.id}`);
  await page.getByRole("tab", { name: "Activity", exact: true }).click();
  await page.getByRole("tab", { name: "Evidence", exact: true }).waitFor();
  await page.getByRole("tab", { name: "Activity", exact: true }).click();
  await page.getByRole("tab", { name: "Evidence", exact: true }).click();
  assert(await page.getByText("1 record", { exact: true }).isVisible());
  await page.getByRole("button", { name: "All records", exact: true }).click();
  assert(await page.getByText("3 records", { exact: true }).isVisible());
  await page
    .getByRole("button", { name: "Browser actions", exact: true })
    .click();
  assert(await page.getByText("1 record", { exact: true }).isVisible());
  await page.getByRole("button", { name: "Network", exact: true }).click();
  assert(await page.getByText("2 records", { exact: true }).isVisible());
  await page
    .getByRole("button", { name: "Linked to findings", exact: true })
    .click();
  await page
    .getByRole("searchbox", { name: "Search evidence" })
    .fill("missing-page");
  assert(await page.getByText("No evidence matches this filter.").isVisible());
  await page.getByRole("searchbox", { name: "Search evidence" }).fill("");
  await page
    .getByRole("button", { name: /POST https:\/\/example\.test\/api\/login/ })
    .click();
  const columns = await page.evaluate(() => {
    const heads = [...document.querySelectorAll(".evidence-table-head > span")];
    const cells = [
      ...document.querySelectorAll(".evidence-summary-row > span"),
    ];
    return heads.map((head, index) =>
      Math.abs(
        head.getBoundingClientRect().x -
          cells[index]!.getBoundingClientRect().x,
      ),
    );
  });
  assert.equal(columns.length, 4);
  assert(
    columns.every((distance) => distance < 2),
    "Evidence headers and values must align",
  );
  await page.screenshot({
    path: "test-results/evidence-desktop.png",
    fullPage: true,
    animations: "disabled",
  });
  await page
    .getByRole("button", { name: "Technical details", exact: true })
    .click();
  await page.getByRole("heading", { name: "Inputs", exact: true }).waitFor();
  await page.getByRole("button", { name: "Copy inputs", exact: true }).click();
  await page.getByText("Copied", { exact: true }).waitFor();
  assert(
    (await page.locator(".trace-detail").innerText()).includes(
      "invalid@example.test",
    ),
  );
  assert(
    (await page.locator(".trace-detail").innerText()).includes("[redacted]"),
  );
  assert(
    (await page.locator(".trace-detail").innerText()).includes("<script>"),
  );
  assert.equal(await page.locator("#content script").count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-sidebar="sidebar"][data-mobile="true"]').waitFor();
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await page.screenshot({
    path: "test-results/traces-mobile.png",
    fullPage: true,
    animations: "disabled",
  });
  await page.getByRole("button", { name: "Run details", exact: true }).click();
  await page
    .getByRole("heading", { name: "Technical details", exact: true })
    .waitFor();
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await page.screenshot({
    path: "test-results/run-details-mobile.png",
    fullPage: true,
    animations: "disabled",
  });
  await page
    .locator(".detail-head")
    .getByRole("button", { name: "More", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "Export", exact: true }).waitFor();
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(
    () => document.activeElement?.textContent === "Edit and rerun",
  );
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(
    () => document.activeElement?.textContent === "Export",
  );
  await page.screenshot({
    path: "test-results/run-menu-mobile.png",
    fullPage: true,
    animations: "disabled",
  });
  await page.keyboard.press("Escape");
  await page.waitForFunction(
    () => document.activeElement?.textContent === "More",
  );
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.screenshot({
    path: "test-results/run-details-desktop.png",
    fullPage: true,
    animations: "disabled",
  });
  await page.getByRole("tab", { name: "Findings", exact: true }).click();
  await mkdir("test-results", { recursive: true });
  await page.screenshot({
    path: "test-results/run-desktop.png",
    fullPage: true,
    animations: "disabled",
  });
  await page.goto(app.origin + "/#agents");
  await page.getByRole("table").waitFor();
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  );
  assert.equal(
    await page
      .locator("table")
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
    true,
  );
  await page.screenshot({
    path: "test-results/agents-desktop.png",
    fullPage: true,
    animations: "disabled",
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-sidebar="sidebar"][data-mobile="true"]').waitFor();
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  );
  await page.screenshot({
    path: "test-results/agents-mobile.png",
    fullPage: true,
    animations: "disabled",
  });
  assert(
    await page
      .locator(".table-card")
      .evaluate((element) => element.scrollWidth <= element.clientWidth),
  );
  for (const button of await page.locator("table button").all()) {
    const bounds = await button.boundingBox();
    assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390);
  }
  const mobileNav = page.getByRole("navigation", { name: "Mobile navigation" });
  assert(await mobileNav.isVisible());
  await page.screenshot({
    path: "/tmp/lux-navigation-mobile.png",
    animations: "disabled",
  });
  await mobileNav.getByRole("button", { name: "Fixes", exact: true }).click();
  await page.getByRole("heading", { name: "Fixes", exact: true }).waitFor();
  assert.equal(
    await mobileNav
      .getByRole("button", { name: "Fixes", exact: true })
      .getAttribute("aria-current"),
    "page",
  );
  await page.goto(app.origin + "/#agents");
  // A copy defaults to its source project and never starts a schedule.
  const connection = {
    name: "logs",
    url: "https://logs.example.test/mcp",
    credentialEnv: "",
    tools: ["search"],
    readOnlyTools: ["search"],
  };
  const sourceProject = app.store.update("project", run.snapshot.project.id, {
    mcps: [connection],
  });
  const destination = app.store.insert(
    "project",
    projectSchema.parse({
      name: "Staging",
      origin: "https://staging.example.test",
      mcps: [connection],
    }),
  );
  const incompatible = app.store.insert(
    "project",
    projectSchema.parse({
      name: "No tools",
      origin: "https://other.example.test",
    }),
  );
  const source = app.store.update("agent", run.agentId, {
    intervalMinutes: 60,
    nextRunAt: Date.now() + 3600000,
    mcpTools: ["logs/search"],
    maxActions: 37,
    maxMinutes: 9,
    maxFindings: 3,
    mode: "coverage",
    role: "Tester",
    strictBrowserScope: true,
    requireCleanup: true,
  });
  await page.goto(`${app.origin}/#agent/${source.id}`);
  await page.getByRole("button", { name: "Copy agent", exact: true }).click();
  assert.equal(await page.locator("#f-intervalMinutes").isVisible(), false);
  assert.equal(await page.getByLabel("Run frequency").textContent(), "Manual");
  assert.equal(await page.locator("#f-intervalMinutes").isVisible(), false);
  assert.equal(
    await page.getByRole("combobox", { name: "Project" }).textContent(),
    `${sourceProject.name} · ${sourceProject.origin}`,
  );
  assert.equal(await page.locator("#f-task").inputValue(), source.task);
  await page.getByRole("button", { name: /^Limit test scope/ }).click();
  assert.equal(
    await page.getByLabel("Additional approved origins").inputValue(),
    source.additionalOrigins!.join("\n"),
  );
  await page.getByLabel("Additional approved origins").scrollIntoViewIfNeeded();
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await page.screenshot({
    path: "/tmp/lux-approved-origins-mobile.png",
    animations: "disabled",
  });
  await page.getByRole("button", { name: /^Limit test scope/ }).click();
  await page.screenshot({
    path: "test-results/copy-agent-mobile.png",
    fullPage: true,
    animations: "disabled",
  });
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(app.store.list("agent").length, 1);
  await page.getByRole("button", { name: "Copy agent", exact: true }).click();
  await choose(
    page.getByRole("combobox", { name: "Project" }),
    `${incompatible.name} · ${incompatible.origin}`,
  );
  await page.getByRole("button", { name: "Create copy", exact: true }).click();
  await page
    .locator("#form-error")
    .filter({ hasText: "Select only MCP tools configured for this project." })
    .waitFor();
  assert.equal(app.store.list("agent").length, 1);
  await choose(
    page.getByRole("combobox", { name: "Project" }),
    `${sourceProject.name} · ${sourceProject.origin}`,
  );
  await page.locator("#f-task").fill("Only the copy changes.");
  await page.getByRole("button", { name: /^Agent options/ }).click();
  for (const label of [
    "User role",
    "Maximum findings",
    "Time limit (minutes)",
    "Action limit",
  ])
    await page.getByLabel(label).fill("");

  await page
    .getByRole("button", { name: "Start testing", exact: true })
    .click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Pause", exact: true }).waitFor();
  assert(await page.locator("#preflight-dialog").isHidden());
  const copied = app.store.list("agent").find((a) => a.id !== source.id)!;
  assert(copied);
  assert.equal(copied.projectId, source.projectId);
  assert.equal(copied.name, `${source.name} (copy)`);
  for (const key of [
    "role",
    "rules",
    "additionalOrigins",
    "mcpTools",
    "mode",
    "maxActions",
    "maxMinutes",
    "maxFindings",
    "strictBrowserScope",
    "requireCleanup",
    "scheduleWindow",
  ] as const)
    assert.deepEqual(copied[key], source[key]);
  assert.equal(copied.task, "Only the copy changes.");
  assert.equal(copied.intervalMinutes, 0);
  assert.equal(copied.nextRunAt, undefined);
  assert.deepEqual(app.store.get("agent", source.id), source);
  assert.equal(app.store.list("run").length, 2);
  assert.equal(
    app.store.list("run").filter((item) => item.agentId === copied.id).length,
    1,
  );
  await page.goto(`${app.origin}/#agent/${copied.id}`);
  await page.getByRole("heading", { name: copied.name, exact: true }).waitFor();
  assert(await page.getByText("No runs yet.", { exact: true }).isHidden());
  for (const copiedRun of app.store
    .list("run")
    .filter((item) => item.agentId === copied.id))
    app.store.remove("run", copiedRun.id);
  assert.equal(app.store.get("agent", source.id).task, source.task);
  await page.goto(`${app.origin}/#agent/${run.agentId}`);
  await page.getByRole("button", { name: "Delete agent" }).click();
  await page
    .getByRole("button", { name: "Delete agent", exact: true })
    .last()
    .click();
  await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
  const {
    id: _id,
    createdAt: _created,
    ...savedRun
  } = app.store.get("run", run.id);
  for (let i = 0; i < 50; i++)
    app.store.insert("run", {
      ...savedRun,
      snapshot: {
        ...savedRun.snapshot,
        agent: { ...savedRun.snapshot.agent, name: `Archived run ${i}` },
      },
    });
  await page.goto(app.origin + "/#runs");
  await page.getByText("51 runs", { exact: true }).waitFor();
  assert(
    (await page.locator("#content .badge").first().boundingBox())!.height < 30,
  );
  assert.equal(await page.locator("#content a.run-row").count(), 50);
  await page.getByRole("button", { name: "Next page", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelectorAll("#content a.run-row").length === 1,
  );
  await page
    .getByLabel("Search", { exact: true })
    .fill("Login and session behavior");
  await page.getByText("1 run", { exact: true }).waitFor();
  await page.locator("#content a.run-row").click();
  await page.getByRole("button", { name: /^Checks \(/ }).waitFor();
  assert(
    await page
      .getByRole("button", { name: "Run again", exact: true })
      .isHidden(),
  );
  assert(
    await page
      .getByRole("button", { name: "Edit and rerun", exact: true })
      .isHidden(),
  );
  const stateResponse = await page.request.get(app.origin + "/api/state");
  assert(
    (await stateResponse.json()).runs.every((r: object) => !("prompts" in r)),
  );
  app.store.update("run", run.id, { prompts: undefined, model: undefined });
  await page.reload();
  await page.getByRole("button", { name: "Run details", exact: true }).click();
  await page.getByText("Not recorded", { exact: true }).waitFor();
  await page.getByText("System prompts", { exact: true }).click();
  await page
    .getByText("Prompts not recorded.", {
      exact: true,
    })
    .waitFor();
  await page.goto(`${app.origin}/#runs`);
  await page.getByText("51 runs", { exact: true }).waitFor();
  await page.setViewportSize({ width: 1440, height: 960 });
  const { id: _agentId, createdAt: _agentCreated, ...agentData } = savedAgent;
  for (let index = 0; index < 55; index++)
    app.store.insert("agent", {
      ...agentData,
      name: `Inventory agent ${index}`,
    });
  await page.goto(app.origin + "/#agents");
  await page
    .getByText(`${app.store.list("agent").length} agents`, { exact: true })
    .waitFor();
  assert.equal(await page.locator("tbody tr").count(), 50);
  await page.getByRole("button", { name: "Next page", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelectorAll("tbody tr").length < 50,
  );
  await page.getByLabel("Search", { exact: true }).fill("Inventory agent 54");
  await page.getByText("1 agent", { exact: true }).waitFor();
  assert.equal(await page.locator("tbody tr").count(), 1);
  await choose(page.getByLabel("Filter by project"), destination.name);
  await page.getByRole("heading", { name: "No matching agents" }).waitFor();
  await page.getByRole("button", { name: "Clear search", exact: true }).click();
  await page
    .getByText(`${app.store.list("agent").length} agents`, { exact: true })
    .waitFor();
  const search = page.getByLabel("Search", { exact: true });
  assert.equal(await search.inputValue(), "");
  await page.waitForFunction(
    () => document.activeElement?.getAttribute("aria-label") === "Search",
  );
  // With agents, the header button is the one way to create an agent.
  assert.equal(
    await page
      .getByRole("region", { name: "Start a test from context" })
      .count(),
    0,
  );
  const [headerBottom, toolbarTop] = await Promise.all([
    page.locator(".page-top").evaluate((e) => e.getBoundingClientRect().bottom),
    page.locator(".toolbar").evaluate((e) => e.getBoundingClientRect().top),
  ]);
  assert(toolbarTop - headerBottom <= 32, "The list starts under the header.");
  assert.equal(await page.getByText("Controls", { exact: true }).count(), 0);
  await page.getByRole("columnheader", { name: "Actions" }).first().waitFor();
  const rowControlStyle = await page
    .locator("tbody tr")
    .first()
    .locator("td:last-child button")
    .evaluateAll((buttons) =>
      buttons.map((button) => {
        const style = getComputedStyle(button);
        return `${style.borderTopWidth} ${style.borderTopColor} ${style.backgroundColor} ${button.getBoundingClientRect().width}`;
      }),
    );
  assert.equal(rowControlStyle.length, 2);
  assert.equal(rowControlStyle[0], rowControlStyle[1]);
  const createStyle = () =>
    page.locator("#new-agent").evaluate((button) => {
      const style = getComputedStyle(button);
      return `${style.backgroundColor} ${style.color} ${style.boxShadow} ${style.borderTopWidth} ${button.getBoundingClientRect().height}`;
    });
  const agentsCreateStyle = await createStyle();
  await page.goto(app.origin + "/#feed");
  await page.locator("#new-agent").waitFor();
  assert.equal(await createStyle(), agentsCreateStyle);
  await page.goto(app.origin + "/#agents");
  await page.getByLabel("Search", { exact: true }).waitFor();
  await page.locator("#new-agent").click();
  await page.getByRole("button", { name: "More options", exact: true }).click();
  assert.equal(await page.getByLabel("Agent name").inputValue(), "");
  await page
    .locator("#editor")
    .getByLabel("What should Lux test?")
    .fill("Check the project pages.");
  await page.screenshot({ path: "test-results/optional-scope-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "test-results/optional-scope-mobile.png" });
  assert(
    await page
      .locator("#editor")
      .evaluate((element) => element.scrollWidth <= element.clientWidth),
  );
  await page.setViewportSize({ width: 1440, height: 960 });
  assert.equal(await scopeToggle.getAttribute("aria-expanded"), "false");
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  const defaultAgent = app.store
    .list("agent")
    .find((agent) => agent.name === "Check the project pages.")!;
  assert(isDefaultScope(defaultAgent.rules));
  assert.equal(new URL(page.url()).hash, `#agent/${defaultAgent.id}`);
  await page.locator("#agents-nav").click();
  await page.getByLabel("Search", { exact: true }).fill(defaultAgent.name);
  await page
    .getByRole("button", { name: `Edit ${defaultAgent.name}`, exact: true })
    .click();
  assert.equal(await scopeToggle.getAttribute("aria-expanded"), "false");
  await scopeToggle.click();
  await waitForMotion();
  assert.equal(await page.getByLabel("Request path").count(), 0);
  await page.getByRole("button", { name: "Add scope rule" }).click();
  await page.getByLabel("Request path").fill("/restricted");
  await scopeToggle.click();
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  assert.equal(
    app.store.get("agent", defaultAgent.id).rules[0]?.path,
    "/restricted",
  );
  await page
    .getByRole("button", { name: `Edit ${defaultAgent.name}`, exact: true })
    .click();
  assert.equal(await scopeToggle.getAttribute("aria-expanded"), "false");
  await scopeToggle.click();
  assert.equal(
    await page.getByLabel("Request path").inputValue(),
    "/restricted",
  );
  await page.getByRole("button", { name: "Remove scope rule" }).click();
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  assert(isDefaultScope(app.store.get("agent", defaultAgent.id).rules));

  const mobile = await browser.newPage({
    viewport: { width: 320, height: 568 },
    isMobile: true,
    hasTouch: true,
  });
  await mobile.goto(`${app.origin}/#agents`);
  await mobile.getByRole("heading", { name: "Agents" }).waitFor();
  const menu = mobile.getByRole("navigation", { name: "Mobile navigation" });
  const menuTrigger = menu.getByRole("button", { name: "More" });
  assert.equal(await menuTrigger.getAttribute("aria-expanded"), "false");
  assert(
    (await menuTrigger.boundingBox())!.height >= 44,
    "The mobile menu must have room for touch.",
  );
  const agentControls = await mobile
    .locator(".table-card td:last-child button")
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getBoundingClientRect()),
    );
  assert(agentControls.every((box) => box.height >= 44 && box.width >= 44));
  assert.equal(agentControls[0]?.top, agentControls[1]?.top);
  await menuTrigger.click();
  assert.equal(await menuTrigger.getAttribute("aria-expanded"), "true");
  assert(
    await menu.locator(".mobile-menu-shell").evaluate((shell) => {
      const box = shell.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && box.top >= 0;
    }),
  );
  await menu.getByRole("button", { name: "Settings" }).click();
  await menu.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  await mobile.waitForFunction(() => {
    const shell = document.querySelector(".mobile-menu-shell")!;
    shell.getBoundingClientRect();
    return shell
      .getAnimations({ subtree: true })
      .every((animation) => animation.playState === "finished");
  });
  const settingsLayout = await menu
    .locator(".mobile-menu-shell")
    .evaluate((shell) => {
      const panel = shell.querySelector<HTMLElement>(".mobile-menu-panel")!;
      const box = shell.getBoundingClientRect();
      const panelBox = panel.getBoundingClientRect();
      const contentHeight = Math.max(
        ...[...panel.children].map(
          (child) =>
            child.getBoundingClientRect().bottom -
            panelBox.top +
            panel.scrollTop,
        ),
      );
      return {
        height: box.height,
        contentHeight,
        chromeHeight: box.height - panelBox.height,
        fitsViewport:
          box.left >= 0 &&
          box.right <= innerWidth &&
          box.top >= 0 &&
          box.bottom <= innerHeight,
        fitsContent:
          box.height <=
          Math.min(
            innerHeight - 32,
            contentHeight + box.height - panelBox.height + 24,
          ),
        noHorizontalOverflow: panel.scrollWidth <= panel.clientWidth,
      };
    });
  assert(settingsLayout.fitsViewport, "Settings must fit the phone viewport.");
  assert(
    settingsLayout.fitsContent,
    "Settings must fit their content without excess empty space.",
  );
  assert(settingsLayout.noHorizontalOverflow);
  const settingsButtons = menu.locator(".mobile-menu-panel button");
  for (const button of await settingsButtons.all()) {
    await button.scrollIntoViewIfNeeded();
    assert(
      await button.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const panel = element
          .closest(".mobile-menu-panel")!
          .getBoundingClientRect();
        return (
          box.height >= 44 &&
          box.width >= 44 &&
          box.top >= panel.top - 1 &&
          box.bottom <= panel.bottom + 1
        );
      }),
      "Every settings action must remain reachable with room for touch.",
    );
  }
  await writeFile(
    "test-results/mobile-settings-layout.json",
    JSON.stringify(
      {
        command: "node test/browser-check.ts",
        viewport: { width: 320, height: 568 },
        settingsActions: await settingsButtons.count(),
        ...settingsLayout,
        passed: true,
      },
      null,
      2,
    ),
  );
  await mobile.screenshot({
    path: "test-results/navigation-settings-mobile.png",
    animations: "disabled",
  });
  await menu.getByRole("button", { name: "Back" }).click();
  await menu.getByRole("button", { name: "Settings" }).click();
  await mobile.keyboard.press("Escape");
  assert.equal(await menuTrigger.getAttribute("aria-expanded"), "false");
  await menuTrigger.click();
  await menu.getByRole("button", { name: "Settings" }).click();
  await menu.getByRole("button", { name: "Workspace" }).click();
  await mobile.getByRole("button", { name: "Close Workspace" }).click();
  assert.equal(await menuTrigger.getAttribute("aria-expanded"), "false");

  await mobile.goto(`${app.origin}/#run/${run.id}`);
  await mobile.getByRole("button", { name: /^Checks \(/ }).waitFor();
  assert(
    await mobile.locator('[role="tablist"]').evaluate(
      (list) =>
        list.scrollWidth <= list.clientWidth &&
        [...list.querySelectorAll('[role="tab"]')].every((tab) => {
          const box = tab.getBoundingClientRect();
          return box.height >= 44 && box.left >= 0 && box.right <= innerWidth;
        }),
    ),
    "All run tabs must fit and remain usable on a narrow phone.",
  );
  await mobile.getByRole("tab", { name: "Activity", exact: true }).click();
  await mobile.getByRole("tab", { name: "Evidence" }).click();
  assert(
    await mobile
      .locator(".evidence-filters button")
      .evaluateAll((buttons) =>
        buttons.every((button) => button.getBoundingClientRect().height >= 44),
      ),
  );
  await mobile.goto(`${app.origin}/#finding/${reportFinding.id}`);
  await mobile
    .getByRole("heading", { name: "Invalid login returns success" })
    .waitFor();
  assert.equal(await mobile.locator(".finding-title strong").count(), 0);

  await mobile.setViewportSize({ width: 768, height: 900 });
  await mobile.goto(`${app.origin}/#agents`);
  await mobile.getByRole("heading", { name: "Agents" }).waitFor();
  assert.equal(
    await mobile
      .locator(".table-card th:nth-child(2)")
      .evaluate((cell) => getComputedStyle(cell).display),
    "none",
  );
  assert(
    await mobile
      .locator(".lux-sidebar")
      .evaluate((sidebar) => sidebar.getBoundingClientRect().right <= 0),
  );

  await mobile.route("**/api/state", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...(await response.json()), hosted: true } });
  });
  await mobile.route("**/api/account/webhooks", (route) =>
    route.fulfill({
      json: [
        {
          kind: "slack",
          configured: true,
          workspaceName: "Test workspace",
          channelName: "bugs",
        },
      ],
    }),
  );
  await mobile.route("**/api/deployments/github", (route) =>
    route.fulfill({ json: { configured: true, installations: [], rules: [] } }),
  );
  let linearConnected = true;
  await mobile.route("**/api/integrations/linear", (route) => {
    if (route.request().method() === "DELETE") linearConnected = false;
    return route.fulfill({
      json: linearConnected
        ? { connected: true, workspace: "Issue workspace" }
        : { connected: false },
    });
  });
  await mobile.setViewportSize({ width: 320, height: 568 });
  await mobile.goto(`${app.origin}/?mobile-settings#agents`);
  await mobile.getByRole("heading", { name: "Agents" }).waitFor();
  await menuTrigger.click();
  await menu.getByRole("button", { name: "Settings" }).click();
  await menu.getByRole("button", { name: "Connections" }).click();
  await mobile.getByText("Test workspace · bugs").waitFor();
  await mobile.getByText("Issue workspace", { exact: false }).waitFor();
  await mobile.getByText("Not connected. Choose a Discord channel").waitFor();
  await mobile.getByRole("button", { name: "Connect GitHub" }).waitFor();
  assert.equal(await mobile.locator(".chat-destination").count(), 4);
  assert(
    await mobile
      .locator("#connections-dialog")
      .evaluate(
        (dialog) => dialog.getBoundingClientRect().width <= window.innerWidth,
      ),
    "Connections must fit a narrow phone.",
  );
  await mobile.screenshot({ path: "/tmp/lux-connections-mobile.png" });
  await mobile.setViewportSize({ width: 1440, height: 900 });
  await mobile.screenshot({ path: "/tmp/lux-connections-desktop.png" });
  await mobile.setViewportSize({ width: 320, height: 568 });
  await mobile.getByText("Manage Slack alerts").click();
  await mobile.getByText("Other destinations").click();
  const webhookGap = await mobile
    .locator("#outgoing-webhook-form")
    .evaluate((form) => {
      const [first, second] = [...form.children];
      return (
        second!.getBoundingClientRect().top -
        first!.getBoundingClientRect().bottom
      );
    });
  assert(webhookGap >= 14, "Webhook fields need clear space between them.");
  await mobile.getByRole("button", { name: "Disconnect Linear" }).click();
  await mobile.getByText("Not connected. Create or link issues").waitFor();
  await mobile.getByRole("button", { name: "Close Connections" }).click();
  linearConnected = true;
  await mobile.goto(`${app.origin}/?linear=connected#agents`);
  await mobile.getByRole("heading", { name: "Connections" }).waitFor();
  await mobile.getByText("Issue workspace", { exact: false }).waitFor();
  await mobile.close();
  const pollingPage = await browser.newPage();
  await pollingPage.clock.install();
  let stateRequests = 0;
  await pollingPage.route("**/api/state**", async (route) => {
    stateRequests++;
    await route.continue();
  });
  await pollingPage.goto(`${app.origin}/#agents`);
  await pollingPage.getByRole("button", { name: "Settings" }).waitFor();
  await pollingPage.waitForLoadState("networkidle");
  const nextPoll = pollingPage.waitForResponse((response) =>
    response.url().includes("/api/state?revision="),
  );
  await pollingPage.clock.runFor(31000);
  assert.equal((await nextPoll).status(), 200);
  assert.equal((await (await nextPoll).json()).unchanged, true);
  await pollingPage.evaluate(() =>
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    }),
  );
  const beforeHidden = stateRequests;
  await pollingPage.clock.fastForward(61000);
  assert.equal(stateRequests, beforeHidden, "Hidden tabs must stop polling.");
  const onReturn = pollingPage.waitForResponse("**/api/state");
  await pollingPage.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  assert(Array.isArray((await (await onReturn).json()).projects));
  const added = app.store.insert(
    "project",
    projectSchema.parse({
      name: "Revision target",
      origin: "https://revision.test",
    }),
  );
  const changed = pollingPage.waitForResponse((response) =>
    response.url().includes("/api/state?revision="),
  );
  await pollingPage.clock.runFor(31000);
  assert(
    (await (await changed).json()).projects.some(
      (project: { id: string }) => project.id === added.id,
    ),
  );
  await pollingPage.close();
  const billingPage = await browser.newPage({
    viewport: { width: 375, height: 812 },
  });
  await billingPage.route("**/api/account/billing", (route) =>
    route.fulfill({
      json: {
        enabled: true,
        cardPresent: false,
        availableUsdMicros: 0,
        creditEnd: "2099-12-31T00:00:00.000Z",
        purchases: [],
      },
    }),
  );
  await billingPage.goto(`${app.origin}/?billing=setup`);
  await billingPage
    .getByRole("heading", { name: "Past credits", exact: true })
    .waitFor();
  await billingPage.getByText("No past purchases.", { exact: true }).waitFor();
  await billingPage.screenshot({
    path: "/tmp/lux-card-start-mobile.png",
    animations: "disabled",
  });
  assert(
    await billingPage
      .locator("#billing-dialog")
      .evaluate(
        (element) => element.getBoundingClientRect().right <= innerWidth,
      ),
  );
  await billingPage.close();
  const layoutPage = await browser.newPage();
  const output = "test-results/mobile-layout";
  await mkdir(output, { recursive: true });
  const reports: unknown[] = [];
  for (const width of [320, 390, 600, 1440]) {
    for (const theme of ["light", "dark"] as const) {
      await layoutPage.setViewportSize({ width, height: 844 });
      await layoutPage.emulateMedia({ colorScheme: theme });
      await layoutPage.goto(app.origin + "/#agents");
      await layoutPage.locator("#new-agent").click();
      await layoutPage.locator("#editor").waitFor();
      await layoutPage.waitForFunction(() =>
        document
          .getAnimations()
          .every(
            (a) =>
              a.playState === "finished" ||
              a.effect?.getComputedTiming().iterations === Infinity,
          ),
      );
      const frame = await layoutPage.locator("#editor").boundingBox();
      assert(frame);
      assert(frame.x >= 0 && frame.x + frame.width <= width);
      if (width <= 600) {
        assert.equal(frame.x, 0);
        assert.equal(frame.y, 0);
        assert.equal(frame.height, 844);
      }
      const action = layoutPage.locator("#save-run-editor");
      assert(await action.isVisible());
      const actionBounds = await action.boundingBox();
      assert(actionBounds && actionBounds.y + actionBounds.height <= 844);
      const report = await checkPage(layoutPage, policy);
      reports.push({ width, theme, ...report });
      await writeFile(
        `${output}/report.json`,
        JSON.stringify(reports, null, 2),
      );
      await layoutPage.screenshot({ path: `${output}/${width}-${theme}.png` });
      assert.deepEqual(report.findings, [], `Editor ${width}px ${theme}`);
      await layoutPage
        .getByRole("button", { name: "Cancel", exact: true })
        .click();
    }
  }
  await layoutPage.close();
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command: "node test/browser-check.ts",
        viewports: [320, 390, 600, 1440],
        checked:
          "Fullscreen phone editor, reachable footer, no horizontal overflow, Lintapple",
        reports: reports.length,
        collapsedInvalidTimeLimit:
          "Save reveals the invalid field without advancing to schedule confirmation",
      },
      null,
      2,
    ),
  );
  assert.deepEqual(errors, []);
  console.log(
    "Browser workflow passed: project, agent, start, pause, resume, stop, and responsive layout.",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
