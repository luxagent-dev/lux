// Rendered settings → HTTP save → local persistence. Production API + PostgreSQL
// and MCP are covered by model-defaults.test.ts. No paid model calls.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-future-models-"));
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const output = "test-results/future-agent-models/ui";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [];
try {
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const project = app.store.insert(
        "project",
        projectSchema.parse({
          origin: `https://models-${width}-${colorScheme}.example.test`,
        }),
      );
      const agent = app.store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          name: "Checkout tests",
          model: "gpt-6-luna",
          maxCostCents: 25,
        }),
      );
      const run = await app.runner.startRun(agent.id);
      app.store.update("run", run.id, { state: "blocked" });
      const before = app.store.get("run", run.id);
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme,
        hasTouch: width === 390,
      });
      const page = await context.newPage();
      // The local fixture has no saved billing-key catalog; keep this unrelated
      // read deterministic. Model saves use the real local HTTP handler.
      await page.route("**/api/account/provider-keys", (route) =>
        route.fulfill({ json: { keys: [] } }),
      );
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
      else await edit.click();
      const model = page.getByRole("combobox", { name: "Model", exact: true });
      await model.waitFor();
      assert.equal(await model.isDisabled(), false);
      assert.equal(
        await page
          .getByRole("combobox", { name: "Execution", exact: true })
          .isDisabled(),
        true,
      );
      assert.equal(
        await page.getByLabel("Projected cost limit (USD)").isDisabled(),
        true,
      );
      const audit = async (state: string) => {
        const report = await checkPage(page, policy);
        const unresolved = report.findings.filter(
          (f) => f.rule === "text-contrast" && f.status === "unresolved",
        );
        const contrastProof = await reviewUnmeasuredContrast(page, unresolved);
        await writeFile(
          `${output}/${width}-${colorScheme}-${state}.json`,
          JSON.stringify({ ...report, contrastProof }, null, 2),
        );
        await page.screenshot({
          path: `${output}/${width}-${colorScheme}-${state}.png`,
        });
        assert.deepEqual(
          report.findings.filter((f) => !unresolved.includes(f)),
          [],
        );
        reports.push({
          width,
          colorScheme,
          state,
          unresolvedContrastReviewed: contrastProof.length,
        });
      };
      await audit("blocked");
      await model.selectOption("claude-sonnet-5-5");
      const save = page.getByRole("button", {
        name: "Save settings",
        exact: true,
      });
      assert.equal(await save.isDisabled(), false);
      if (width === 390) await save.tap();
      else {
        await save.focus();
        await page.keyboard.press("Enter");
      }
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      assert.equal(app.store.get("agent", agent.id).model, "claude-sonnet-5-5");
      assert.deepEqual(app.store.get("run", run.id), before);
      await page.reload();
      await page.evaluate((theme) => {
        document.documentElement.dataset.mode = theme;
      }, colorScheme);
      await edit.waitFor();
      await edit.click();
      await model.waitFor();
      assert.equal(await model.inputValue(), "claude-sonnet-5-5");
      await audit("saved");
      await context.close();
      app.store.update("run", run.id, { state: "stopped" });
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "node test/future-model-browser.ts",
        reports,
        result: "passed",
        paidCalls: 0,
        billingCatalogFixture: true,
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
