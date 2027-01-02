import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, devices } from "playwright";
import { createLux } from "./local-server.ts";
import {
  chooseAgentModel,
  nameAgent,
  openManualAgentEditor,
} from "./agent-actions.ts";
import { checkPage } from "./ui-audit.ts";
import { assertSteadyHover, launchWithScrollbars } from "./steady-hover.ts";
import { projectSchema } from "../src/domain.ts";
import { DEFAULT_TEST } from "../src/test-defaults.ts";

// The core workspace journey owns browser wiring and client state. Domain/API
// suites own model catalogs, schedule permutations, ownership and billing rules.
const directory = await mkdtemp(join(tmpdir(), "lux-core-browser-"));
const output = "test-results/core-browser";
await mkdir(output, { recursive: true });
process.env.OPENAI_API_KEY = "offline-test-not-real";
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch();
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipts: unknown[] = [];
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    reducedMotion: "reduce",
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  app.store.insert(
    "project",
    projectSchema.parse({ origin: "https://example.test" }),
  );
  await page.goto(`${app.origin}/#agents`);
  await openManualAgentEditor(page);
  // The default assignment is a suggestion, not text to delete first.
  const newTask = page.locator("#editor").getByLabel("What should Lux test?");
  assert.equal(await newTask.inputValue(), "");
  assert.equal(await newTask.getAttribute("placeholder"), DEFAULT_TEST.task);
  await nameAgent(page, "Checkout journey");
  await page
    .locator("#editor")
    .getByLabel("What should Lux test?")
    .fill("Check that saved addresses survive reload.");
  await page.locator("#f-maxCostDollars").fill("0.25");
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  const agent = app.store.list("agent")[0]!;
  assert.equal(app.store.list("run").length, 0);
  assert.equal(agent.maxCostCents, 25);

  // An assignment-only edit must keep inherited runtime/model defaults absent.
  app.store.update("agent", agent.id, {
    model: undefined,
    execution: undefined,
  });
  await page.goto(`${app.origin}/#agent/${agent.id}`);
  const edit = page.getByRole("button", {
    name: "Edit agent settings",
    exact: true,
  });
  await edit.click();
  const assignment = "Check checkout, including keyboard navigation.";
  await page
    .locator("#editor")
    .getByLabel("What should Lux test?")
    .fill(assignment);
  let failSave = true;
  await page.route(`**/api/agents/${agent.id}`, (route) =>
    route.request().method() === "PUT" && failSave
      ? route.fulfill({ status: 503, json: { error: "Save interrupted." } })
      : route.continue(),
  );
  await page
    .getByRole("button", { name: "Save settings", exact: true })
    .click();
  await page.getByText("Save interrupted.", { exact: true }).waitFor();
  assert.equal(
    await page
      .locator("#editor")
      .getByLabel("What should Lux test?")
      .inputValue(),
    assignment,
  );
  failSave = false;
  await page
    .getByRole("button", { name: "Save settings", exact: true })
    .click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  const inherited = app.store.get("agent", agent.id);
  assert.equal(inherited.task, assignment);
  assert.equal(inherited.model, undefined);
  assert.equal(inherited.execution, undefined);

  // A runtime-only edit preserves the assignment and the existing schedule.
  const scheduleWindow = {
    days: [1, 2, 3, 4, 5],
    start: "09:00",
    end: "17:00",
    maxRunsPerMonth: 40,
  };
  app.store.update("agent", agent.id, { intervalMinutes: 60, scheduleWindow });
  await page.reload();
  await edit.click();
  const model = page.locator("#f-model");
  await chooseAgentModel(page, "GPT-6.2 Astra");
  await chooseAgentModel(page, "GPT-6 Luna", "Show smaller models");
  await page
    .getByRole("button", { name: "Save settings", exact: true })
    .click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  const saved = app.store.get("agent", agent.id);
  assert.equal(saved.task, assignment);
  assert.equal(saved.intervalMinutes, 60);
  assert.deepEqual(saved.scheduleWindow, scheduleWindow);
  assert.equal(saved.model, "gpt-6-luna");
  await edit.click();
  assert.equal(
    await page
      .locator("#editor")
      .getByLabel("What should Lux test?")
      .inputValue(),
    assignment,
  );
  assert.equal(await model.getAttribute("aria-label"), "Model: GPT-6 Luna");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();

  // Old two-field briefs still fit the one editable assignment field.
  const legacyTask = "t".repeat(12000),
    legacyInstructions = "i".repeat(12000);
  app.store.update("agent", agent.id, {
    task: legacyTask,
    systemPrompt: legacyInstructions,
    intervalMinutes: 0,
    execution: "openai_hosted",
  });
  await page.reload();
  await edit.click();
  const merged = `${legacyTask}\n\n${legacyInstructions}`;
  assert.equal(
    await page
      .locator("#editor")
      .getByLabel("What should Lux test?")
      .inputValue(),
    merged,
  );
  assert.equal(
    await page
      .locator("#editor")
      .getByLabel("What should Lux test?")
      .getAttribute("maxlength"),
    "24002",
  );
  await page
    .getByRole("button", { name: "Save settings", exact: true })
    .click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  assert.equal(app.store.get("agent", agent.id).task, merged);
  assert.equal(app.store.get("agent", agent.id).systemPrompt || "", "");

  let ready = false,
    starts = 0;
  await page.route("**/api/agents/*/preflight", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      json: {
        ...(await response.json()),
        ready,
        checks: [
          {
            label: "OpenAI access",
            status: ready ? "pass" : "fail",
            detail: ready ? "Ready" : "Add an OpenAI key.",
          },
        ],
      },
    });
  });
  await page.route("**/api/agents/*/runs", async (route) => {
    starts++;
    assert.notEqual(route.request().postDataJSON().paymentMethod, "prepaid");
    await route.continue();
  });
  await page.getByRole("button", { name: "Run now", exact: true }).click();
  await page.locator("#preflight-dialog").waitFor();
  assert.equal(starts, 0);
  await page
    .locator("#preflight-dialog")
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  ready = true;
  await page
    .getByRole("button", { name: "Run now", exact: true })
    .evaluate((button) => {
      (button as HTMLButtonElement).click();
      (button as HTMLButtonElement).click();
    });
  await page.getByRole("button", { name: "Pause", exact: true }).waitFor();
  assert.equal(starts, 1);
  assert.equal(app.store.list("run").length, 1);
  const run = app.store.list("run")[0]!;
  const control = `${app.origin}/api/runs/${run.id}/control`;
  const pause = page.waitForResponse(control);
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  assert.ok((await pause).ok());
  await app.runner.step(run.id);
  await page.getByRole("button", { name: "Resume", exact: true }).waitFor();
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await page.getByRole("button", { name: "Pause", exact: true }).waitFor();
  await page
    .getByRole("button", { name: "Stop and clean up", exact: true })
    .click();
  const stop = page.waitForResponse(control);
  await page
    .getByRole("button", { name: "Stop and clean up", exact: true })
    .click();
  assert.ok((await stop).ok());
  await app.runner.step(run.id);
  assert.equal(app.store.get("run", run.id).state, "stopped");
  receipts.push({
    state: "create-edit-start-stop",
    agent: agent.id,
    run: run.id,
    starts,
  });

  // One phone path verifies the distinct navigation shell and editor controls.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${app.origin}/#agents`);
  const navigation = page.getByRole("navigation", {
    name: "Mobile navigation",
  });
  // Every phone tab marks the current page the same way, Findings included.
  const activeTab = async () => {
    await page.waitForLoadState("networkidle");
    await page.mouse.move(0, 0);
    await page.waitForFunction(() => document.getAnimations().length === 0);
    return navigation.locator("a[aria-current]").evaluate((tab) => {
      const style = getComputedStyle(tab);
      const marker = getComputedStyle(tab, "::before");
      return `${style.backgroundColor} ${style.borderRadius} ${marker.content} ${marker.height}`;
    });
  };
  const agentsTab = await activeTab();
  await page.goto(`${app.origin}/#findings`);
  await page.locator(".findings-inbox-page").waitFor();
  assert.equal(await activeTab(), agentsTab);
  await page.goto(`${app.origin}/#runs`);
  await page.getByRole("heading", { name: "Runs", exact: true }).waitFor();
  assert.equal(await activeTab(), agentsTab);
  await navigation.getByRole("link", { name: "Agents", exact: true }).click();
  await page
    .getByRole("link", { name: "Checkout journey", exact: true })
    .click();
  await edit.click();
  await page
    .locator("#editor")
    .getByLabel("What should Lux test?")
    .fill(assignment);
  await page
    .getByRole("button", { name: "Save settings", exact: true })
    .click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  assert.equal(app.store.get("agent", agent.id).task, assignment);
  await navigation
    .getByRole("button", { name: "Settings", exact: true })
    .click();
  await page.getByRole("dialog", { name: "Settings", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.mouse.move(0, 0);
  await page.getByRole("heading", { level: 1 }).click();
  const report = await checkPage(page, policy);
  assert.deepEqual(report.findings, []);
  await page.screenshot({ path: `${output}/phone.png`, fullPage: true });
  receipts.push({ state: "phone-navigation-settings-save", report });

  // A tap on the icon-only row menu opens the menu without leaving its
  // desktop tooltip over the list.
  const phone = await browser.newPage({
    ...devices["iPhone 13"],
    reducedMotion: "reduce",
  });
  phone.on("pageerror", (error) => errors.push(error.message));
  await phone.goto(`${app.origin}/#agents`);
  const actions = phone.getByRole("button", {
    name: "Actions for Checkout journey",
    exact: true,
  });
  await actions.tap();
  await phone.getByRole("menuitem", { name: "Edit", exact: true }).waitFor();
  assert.equal(
    await phone.getByRole("tooltip", { name: "Agent actions" }).isVisible(),
    false,
  );
  const target = await actions.boundingBox();
  assert.ok(target && target.width >= 44 && target.height >= 44);
  await phone.screenshot({ path: `${output}/phone-agent-actions.png` });
  await phone.close();
  receipts.push({ state: "phone-agent-actions-tap", target });

  // With classic scrollbars, the row menu's tooltip must not push the list
  // into overflow and flicker the page.
  const scrollbars = await launchWithScrollbars();
  try {
    const desktop = await scrollbars.newPage({
      viewport: { width: 1440, height: 900 },
    });
    await desktop.goto(`${app.origin}/#agents`);
    const frames = await assertSteadyHover(
      desktop.getByRole("button", {
        name: "Actions for Checkout journey",
        exact: true,
      }),
    );
    await desktop
      .getByRole("tooltip", { name: "Agent actions" })
      .waitFor({ state: "visible" });
    await desktop.screenshot({
      path: `${output}/desktop-agent-actions-hover.png`,
    });
    receipts.push({ state: "desktop-agent-actions-hover", frames });
  } finally {
    await scrollbars.close();
  }
  assert.deepEqual(errors, []);
  // The run list keeps headings aligned and filters keyboard accessible.
  {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    await page.goto(`${app.origin}/#runs`);
    await page.locator(".run-row").first().waitFor();
    const edges = await page.evaluate(() => {
      const columns = (selector: string) =>
        Array.from(document.querySelector(selector)!.children, (el, i) => {
          const box = el.getBoundingClientRect();
          return Math.round(i < 5 ? box.left : box.right);
        });
      return { head: columns(".run-head"), row: columns(".run-row") };
    });
    assert.equal(edges.head.length, 7);
    assert.deepEqual(edges.head, edges.row);
    const filter = page.getByRole("button", { name: "Filter", exact: true });
    await filter.press("Enter");
    await page
      .getByRole("dialog")
      .getByRole("combobox", { name: "Outcome" })
      .waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await filter.click();
    const from = page.getByLabel("From", { exact: true });
    // A year typed directly into the field can exceed the picker maximum.
    await from.evaluate((input: HTMLInputElement) => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(input, "12026-01-01");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(await from.inputValue(), "12026-01-01");
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    assert.equal(await filter.count(), 1);
    receipts.push({ check: "run-columns", edges });
    await page.close();
  }
  // Check text spacing on desktop and the full tap target on touch screens.
  for (const hasTouch of [false, true]) {
    const page = await browser.newPage({
      viewport: { width: hasTouch ? 390 : 1440, height: 900 },
      hasTouch,
    });
    await page.goto(`${app.origin}/#search`);
    await page.getByPlaceholder("Search this workspace").waitFor();
    const tabs = page.getByRole("group", { name: "Show" }).getByRole("button");
    await tabs.first().waitFor();
    assert.equal(await tabs.count(), 5);
    await page.evaluate(() => document.fonts.ready);
    if (hasTouch) {
      for (const tab of await tabs.all()) {
        await tab.scrollIntoViewIfNeeded();
        const reachable = await tab.evaluate((button) => {
          const box = button.getBoundingClientRect();
          return (
            // The tap area can be wider than the button people see.
            [
              [-21, 0],
              [21, 0],
              [0, -21],
              [0, 21],
            ].every(([x, y]) =>
              button.contains(
                document.elementFromPoint(
                  box.left + box.width / 2 + x!,
                  box.top + box.height / 2 + y!,
                ),
              ),
            )
          );
        });
        assert.ok(
          reachable,
          `${await tab.innerText()} needs a 44px tap target`,
        );
      }
      receipts.push({ check: "filter-tab-touch" });
    } else {
      const labels = await tabs.evaluateAll((buttons) =>
        buttons.map((button) => {
          const range = document.createRange();
          range.selectNodeContents(button);
          const { left, right } = range.getBoundingClientRect();
          return { left, right };
        }),
      );
      const gaps = labels
        .slice(1)
        .map((tab, index) => Math.round(tab.left - labels[index]!.right));
      assert.equal(
        new Set(gaps).size,
        1,
        `Uneven tab gaps: ${gaps.join(", ")}`,
      );
      receipts.push({ check: "filter-tab-spacing", gaps });
    }
    await page.close();
  }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command: "node --import ./test/offline-openai.ts test/browser-check.ts",
        synthetic: true,
        paidCalls: 0,
        receipts,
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
