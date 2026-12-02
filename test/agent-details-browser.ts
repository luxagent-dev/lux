import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { seedRunState } from "./run-fixture.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import { checkPage } from "./ui-audit.ts";
import { repairSettingsSchema } from "../src/repair-plan.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-agent-details-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const output =
  process.env.LUX_AGENT_DETAILS_ARTIFACTS || "test-results/agent-details";
await mkdir(output, { recursive: true });
const reports: unknown[] = [],
  errors: string[] = [];
const before = process.argv.includes("--capture-before");
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({
      name: "Fieldwork",
      origin: "https://fieldwork.example",
    }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      name: "Checkout and account flows",
      projectId: project.id,
      task: "Find reproducible bugs in checkout, discounts, account settings, and order history.",
      mode: "vanilla",
      model: "gpt-6.2-sol",
      maxCostCents: 100,
    }),
  );
  const run = await app.runner.startRun(agent.id);
  await seedRunState(app.store, run.id, "completed");
  app.store.db
    .prepare(
      "UPDATE records SET data=json_set(data, '$.createdAt', ?) WHERE id=?",
    )
    .run("2026-11-28T20:09:00.000Z", run.id);
  const finding = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Removing a discount blocks checkout",
    impact:
      "Customers cannot place an order after removing an applied discount.",
    severity: "high",
    surface: "https://fieldwork.example/checkout",
    expected: "The order is placed.",
    actual: "The order is rejected with a discount validation error.",
    steps: "Add an item. Apply a discount. Remove it. Place the order.",
    basis: "The checkout allows discount removal.",
    evidenceIds: [],
    status: "confirmed",
    fingerprint: "discount-checkout",
  });
  for (const [device, width, height] of [
    ["desktop", 1440, 960],
    ["mobile", 390, 844],
    ["narrow", 320, 844],
  ] as const) {
    const page = await browser.newPage({
      viewport: { width, height },
      colorScheme: "dark",
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(10000);
    page.on("pageerror", (error) => errors.push(error.message));
    let failSave = false,
      failResult = false;
    await page.route("**/api/projects/*/repairs", (route) =>
      route.fulfill({
        json: {
          settings: repairSettingsSchema.parse({
            enabled: false,
            repository: "acme/shop",
            maxMinutes: 5,
            maxCostCents: 100,
          }),
          attempts: [],
          reviewUrl: null,
        },
      }),
    );
    await page.route("**/api/deployments/github", (route) =>
      route.fulfill({ json: { installations: [] } }),
    );
    await page.route(`**/api/agents/${agent.id}`, async (route) => {
      if (route.request().method() === "PUT" && failSave)
        return route.fulfill({
          status: 409,
          json: { error: "Settings could not be saved." },
        });
      return route.continue();
    });
    await page.route(`**/api/runs/${run.id}`, (route) =>
      failResult
        ? route.fulfill({ status: 503, json: { error: "Result unavailable." } })
        : route.continue(),
    );
    await page.goto(`${app.origin}/#agent/${agent.id}`);
    await page
      .getByRole("heading", { name: agent.name, exact: true })
      .waitFor();
    if (before) {
      await page
        .getByRole("button", { name: "Save fix settings", exact: true })
        .waitFor();
      await page.screenshot({
        path: `${output}/before-${device}.png`,
        animations: "disabled",
      });
      await page.close();
      continue;
    }
    const latest = page.getByRole("region", {
      name: "Latest result",
      exact: true,
    });
    await latest.getByText(finding.title, { exact: true }).waitFor();
    assert.equal(
      await latest.getByText(finding.impact!, { exact: true }).count(),
      1,
    );
    assert.equal(
      await latest
        .getByRole("link", { name: "View result", exact: true })
        .getAttribute("href"),
      `#run/${run.id}`,
    );
    assert.equal(await page.getByLabel("Minutes per fix").count(), 0);
    if (width === 390)
      assert(
        await latest.evaluate(
          (e) => e.getBoundingClientRect().bottom < innerHeight - 64,
        ),
        "Latest result must fit above mobile navigation",
      );
    const audit = async (state: string) => {
      const report = await checkPage(page, policy);
      const proof = await reviewUnmeasuredContrast(page, report.findings);
      reports.push({
        device,
        width,
        height,
        state,
        ...report,
        contrastProof: proof,
      });
      const reviewed = new Set(proof.map((item) => item.selector));
      assert.deepEqual(
        report.findings.filter((item) => !reviewed.has(item.selector)),
        [],
        `${device}: ${state}`,
      );
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        `${state}: horizontal overflow`,
      );
    };
    await audit("default");
    await page.screenshot({
      path: `${output}/after-${device}.png`,
      animations: "disabled",
    });
    const edit = page.getByRole("button", {
      name: "Edit agent settings",
      exact: true,
    });
    await edit.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("dialog").waitFor();
    await page
      .getByRole("combobox", { name: "Model", exact: true })
      .selectOption("gpt-6-luna");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(app.store.get("agent", agent.id).model, "gpt-6.2-sol");
    assert(await edit.evaluate((e) => e === document.activeElement));
    await edit.click();
    await page
      .getByRole("combobox", { name: "Model", exact: true })
      .selectOption("gpt-6-luna");
    assert.equal(
      await page
        .getByRole("combobox", { name: "Execution", exact: true })
        .count(),
      0,
    );
    await page
      .getByLabel("Projected cost limit (USD)", { exact: true })
      .fill("0.75");
    failSave = true;
    await page
      .getByRole("button", { name: "Save settings", exact: true })
      .click();
    await page
      .getByRole("alert")
      .getByText("Settings could not be saved.", { exact: true })
      .waitFor();
    assert.equal(
      await page
        .getByLabel("Projected cost limit (USD)", { exact: true })
        .inputValue(),
      "0.75",
    );
    await audit("save error");
    failSave = false;
    await page
      .getByRole("button", { name: "Save settings", exact: true })
      .click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    assert.equal(app.store.get("agent", agent.id).model, "gpt-6-luna");
    assert.equal(
      app.store.get("agent", agent.id).execution ?? "openai_hosted",
      "openai_hosted",
    );
    assert.equal(app.store.get("agent", agent.id).maxCostCents, 75);
    app.store.update("agent", agent.id, {
      model: "gpt-6.2-sol",
      execution: "openai_hosted",
      maxCostCents: 100,
    });
    await page.reload();
    await latest.getByText(finding.title, { exact: true }).waitFor();
    await page
      .getByRole("button", { name: "Configure fixes", exact: true })
      .click();
    await page.getByLabel("Minutes per fix").waitFor();
    assert.equal(
      await page.getByLabel("Projected cost limit per fix (USD)").inputValue(),
      "1.00",
    );
    await audit("fix settings");
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await page
      .getByRole("button", { name: "Delete agent", exact: true })
      .click();
    await page.getByText(/Run history stays saved/).waitFor();
    await page.screenshot({
      path: `${output}/delete-${device}.png`,
      animations: "disabled",
    });
    await page.keyboard.press("Escape");
    assert(app.store.get("agent", agent.id));
    failResult = true;
    await page.reload();
    await latest
      .getByRole("button", { name: "Retry latest result", exact: true })
      .waitFor();
    await audit("latest result error");
    failResult = false;
    await latest
      .getByRole("button", { name: "Retry latest result", exact: true })
      .click();
    await latest.getByText(finding.title, { exact: true }).waitFor();
    await page.route("**/api/state*", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        json: {
          ...(await response.json()),
          bounded: true,
          runs: [],
          findings: [],
        },
      });
    });
    await page.reload();
    await latest.getByText(finding.title, { exact: true }).waitFor();
    await audit("bounded history");
    await page.evaluate(() => (document.documentElement.style.zoom = "2"));
    await audit("200 percent zoom");
    await page.close();
  }
  const emptyAgent = app.store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id, name: "New agent" }),
  );
  const emptyPage = await browser.newPage();
  await emptyPage.goto(`${app.origin}/#agent/${emptyAgent.id}`);
  await emptyPage.getByText("No runs yet.", { exact: true }).waitFor();
  assert.equal(
    await emptyPage.getByText("No runs yet.", { exact: true }).count(),
    1,
  );
  assert.equal(
    await emptyPage
      .getByRole("region", { name: "Run history", exact: true })
      .count(),
    0,
  );
  const active = await app.runner.startRun(emptyAgent.id);
  await emptyPage.reload();
  await emptyPage.getByText("Run in progress", { exact: true }).waitFor();
  await emptyPage
    .getByRole("button", { name: "Edit agent settings", exact: true })
    .click();
  assert.equal(
    await emptyPage
      .getByRole("combobox", { name: "Model", exact: true })
      .isDisabled(),
    false,
    "Future-run model settings stay editable while the current run finishes.",
  );
  await emptyPage.keyboard.press("Escape");
  await seedRunState(app.store, active.id, "failed");
  await emptyPage.reload();
  await emptyPage.getByText("Run did not finish", { exact: true }).waitFor();
  await seedRunState(app.store, active.id, "completed");
  await emptyPage.reload();
  await emptyPage.getByText("No confirmed bugs", { exact: true }).waitFor();
  await emptyPage.close();
  assert.deepEqual(errors, []);
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        before,
        errors,
        source:
          "Synthetic local browser → existing APIs → SQLite. No paid providers.",
        reports,
      },
      null,
      2,
    ),
  );
} finally {
  await writeFile(`${output}/ui-report.json`, JSON.stringify(reports, null, 2));
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
