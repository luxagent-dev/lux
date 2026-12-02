import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { repairSettingsSchema } from "../src/repair-plan.ts";
import { createLux } from "./local-server.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-settings-ownership-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const output =
  process.env.LUX_SETTINGS_ARTIFACTS || "test-results/settings-ownership";
const before = process.argv.includes("--capture-before");
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [];
const errors: string[] = [];
await mkdir(output, { recursive: true });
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
      name: "Checkout tests",
      projectId: project.id,
      mode: "vanilla",
      task: "Check checkout and discount removal.",
      model: "gpt-6.2-sol",
      maxCostCents: 100,
    }),
  );
  const run = await app.runner.startRun(agent.id);
  app.store.update("run", run.id, { state: "completed" });
  const finding = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Removing a discount blocks checkout",
    severity: "high",
    surface: "/checkout",
    expected: "The order is placed.",
    actual: "The order is rejected.",
    steps: "Apply a discount. Remove it. Place the order.",
    basis: "Checkout allows discount removal.",
    evidenceIds: [],
    status: "confirmed",
    fingerprint: "settings-ownership",
  });
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 960 },
        colorScheme,
        hasTouch: width === 390,
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      page.on("pageerror", (error) => errors.push(error.message));
      let settings = repairSettingsSchema.parse({
        enabled: true,
        repository: "acme/shop",
        maxCostCents: 100,
      });
      let ruleEnabled = true;
      await page.route("**/api/state*", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          json: { ...(await response.json()), hosted: true },
        });
      });
      await page.route("**/api/projects/*/files", (route) =>
        route.fulfill({ json: [] }),
      );
      await page.route("**/api/account/provider-keys", (route) =>
        route.fulfill({ json: { keys: [] } }),
      );
      await page.route("**/api/account/webhooks", (route) =>
        route.fulfill({ json: [] }),
      );
      await page.route("**/api/integrations/linear", (route) =>
        route.fulfill({ json: { configured: false } }),
      );
      await page.route("**/api/deployments/github", (route) =>
        route.fulfill({
          json: {
            configured: true,
            installations: [{ installation_id: 42, account_login: "acme" }],
            rules: [
              {
                id: "deployment-rule",
                repository_name: "acme/shop",
                agent_id: agent.id,
                enabled: ruleEnabled,
                max_runs_per_day: 1,
              },
            ],
          },
        }),
      );
      await page.route(
        "**/api/deployments/github/rules/deployment-rule",
        (route) => {
          ruleEnabled = route.request().postDataJSON().enabled;
          return route.fulfill({ json: {} });
        },
      );
      await page.route("**/api/deployments/github/repositories?*", (route) =>
        route.fulfill({
          json: {
            repositories: [{ id: 1, full_name: "acme/shop" }],
            hasMore: false,
          },
        }),
      );
      await page.route("**/api/reviews/repositories", (route) =>
        route.fulfill({
          json: {
            repositories: [{ id: 1, full_name: "acme/shop" }],
            hasMore: false,
          },
        }),
      );
      await page.route(`**/api/projects/${project.id}/repairs`, (route) => {
        if (route.request().method() === "PUT")
          settings = repairSettingsSchema.parse(route.request().postDataJSON());
        return route.fulfill({
          json: { settings, attempts: [], reviewUrl: null },
        });
      });
      await page.route("**/api/account", (route) =>
        route.fulfill({
          json: {
            limits: { concurrent_runs: 2, monthly_minutes: 300 },
            allowance: { concurrent_runs: 2, monthly_minutes: 300 },
            usedMinutes: 0,
            reservedMinutes: 0,
            evidenceRetention: { days: 30 },
          },
        }),
      );
      await page.route("**/api/tests", (route) => route.fulfill({ json: [] }));
      const audit = async (state: string) => {
        const report = await checkPage(page, policy);
        const contrastProof = await reviewUnmeasuredContrast(
          page,
          report.findings,
        );
        const reviewed = new Set(contrastProof.map((item) => item.selector));
        reports.push({ width, colorScheme, state, ...report, contrastProof });
        await writeFile(
          `${output}/${width}-${colorScheme}-${state}.json`,
          JSON.stringify({ ...report, contrastProof }, null, 2),
        );
        await page.screenshot({
          path: `${output}/${width}-${colorScheme}-${state}.png`,
        });
        assert.deepEqual(
          report.findings.filter((item) => !reviewed.has(item.selector)),
          [],
          state,
        );
      };
      const openMenu = async (name: string) => {
        await page
          .getByRole("button", { name: "Settings", exact: true })
          .click();
        await page
          .getByRole(width === 390 ? "button" : "menuitem", {
            name,
            exact: true,
          })
          .click();
      };
      await page.goto(`${app.origin}/#agent/${agent.id}`);
      await page.evaluate((theme) => {
        document.documentElement.dataset.mode = theme;
      }, colorScheme);
      const edit = page.getByRole("button", {
        name: "Edit agent settings",
        exact: true,
      });
      await edit.waitFor();
      if (width === 390) await edit.tap();
      else {
        await edit.focus();
        await page.keyboard.press("Enter");
      }
      await page
        .getByRole("combobox", { name: "Model", exact: true })
        .waitFor();
      if (before) {
        await page.getByRole("dialog").getByRole("heading").first().click();
        await page.mouse.move(0, 0);
        await checkPage(page, policy);
        await page.screenshot({
          path: `${output}/${width}-${colorScheme}-agent-editor.png`,
        });
        await context.close();
        continue;
      }
      const editor = page.getByRole("dialog", {
        name: "Agent settings",
        exact: true,
      });
      await editor.waitFor();
      assert.equal(
        await editor
          .getByRole("combobox", { name: "Model", exact: true })
          .count(),
        1,
      );
      assert.equal(
        await editor
          .getByRole("combobox", { name: "Billing account", exact: true })
          .count(),
        1,
      );
      assert.equal(
        await editor
          .getByRole("button", { name: /Connect Slack|Change Slack channel/ })
          .count(),
        0,
      );
      await editor.getByLabel("What should Lux test?").waitFor();
      await editor.getByRole("heading").first().click();
      await page.mouse.move(0, 0);
      await audit("agent-editor");
      await editor
        .getByRole("combobox", { name: "Model", exact: true })
        .selectOption("gpt-6-luna");
      assert.equal(
        await editor
          .getByRole("combobox", { name: "Execution", exact: true })
          .count(),
        0,
      );
      await editor
        .getByLabel("Projected cost limit (USD)", { exact: true })
        .fill("0.75");
      await editor
        .getByRole("button", { name: "Save settings", exact: true })
        .click();
      await editor.waitFor({ state: "hidden" });
      const saved = app.store.get("agent", agent.id);
      assert.equal(saved.model, "gpt-6-luna");
      assert.equal(saved.execution ?? "openai_hosted", "openai_hosted");
      assert.equal(saved.maxCostCents, 75);
      assert.equal(saved.mode, "vanilla");
      assert.equal(saved.task, "Check checkout and discount removal.");
      assert.equal(
        await page
          .getByRole("button", { name: "Edit assignment", exact: true })
          .count(),
        0,
      );
      await page
        .getByRole("button", { name: "Run after deployment", exact: true })
        .click();
      await page.locator("#connections-dialog").waitFor();
      await page.getByText("Repository: acme/shop", { exact: true }).waitFor();
      assert.equal(await page.locator("#deployment-dialog").count(), 0);
      await page.getByRole("button", { name: "Turn off", exact: true }).click();
      await page
        .getByRole("button", { name: "Turn on", exact: true })
        .waitFor();
      await audit("connections-deployments");
      await page.keyboard.press("Escape");
      await openMenu("Connections");
      await page
        .getByRole("button", { name: "Turn on", exact: true })
        .waitFor();
      assert.equal(ruleEnabled, false);
      await page.keyboard.press("Escape");
      await openMenu("Workspace");
      await page
        .getByRole("button", { name: "Fix settings", exact: true })
        .click();
      const fixDialog = page.getByRole("dialog", {
        name: "Project fix settings",
        exact: true,
      });
      await fixDialog.getByLabel("Minutes per fix").waitFor();
      await fixDialog
        .getByLabel("Projected cost limit per fix (USD)")
        .fill("0.50");
      await fixDialog
        .getByRole("button", { name: "Save fix settings", exact: true })
        .click();
      await page.waitForFunction(
        () => !document.querySelector('button[type="submit"]:disabled'),
      );
      assert.equal(settings.maxCostCents, 50);
      await audit("project-fix-settings");
      await page.keyboard.press("Escape");
      await page.goto(`${app.origin}/#finding/${finding.id}`);
      const fix = page.locator(".finding-fix-panel");
      await fix
        .getByRole("button", { name: "Project settings", exact: true })
        .waitFor();
      assert.equal(await fix.locator("form").count(), 0);
      await fix
        .getByRole("button", { name: "Project settings", exact: true })
        .click();
      await fixDialog
        .getByLabel("Projected cost limit per fix (USD)")
        .waitFor();
      assert.equal(
        await fixDialog
          .getByLabel("Projected cost limit per fix (USD)")
          .inputValue(),
        "0.50",
      );
      await page.keyboard.press("Escape");
      assert.equal(new URL(page.url()).hash, `#finding/${finding.id}`);
      await context.close();
      app.store.update("agent", agent.id, {
        model: "gpt-6.2-sol",
        execution: "openai_hosted",
        maxCostCents: 100,
      });
    }
  if (!before) {
    const inherited = app.store.insert(
      "agent",
      agentSchema.parse({
        name: "Inherited settings",
        projectId: project.id,
      }),
    );
    const page = await browser.newPage();
    await page.goto(`${app.origin}/#agent/${inherited.id}`);
    await page
      .getByRole("button", { name: "Edit agent settings", exact: true })
      .click();
    await page
      .getByLabel("What should Lux test?")
      .fill("Check that sign-in rejects an incorrect password.");
    await page
      .getByRole("button", { name: "Save settings", exact: true })
      .click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    assert.equal(app.store.get("agent", inherited.id).execution, undefined);
    assert.equal(app.store.get("agent", inherited.id).model, undefined);
    await page.close();
  }
  assert.deepEqual(errors, []);
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "node test/settings-ownership-browser.ts",
        before,
        reports,
        errors,
        source:
          "Synthetic browser journey. Agent saves use the local HTTP API and SQLite. Connection and repair responses are fixtures. No paid model calls or cloud resources.",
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
