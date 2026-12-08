// Rendered editor → HTTP save → local persistence while a run is unfinished.
// Production API + PostgreSQL are covered by model-defaults.test.ts and
// local-execution.test.ts. No paid model calls.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-edit-during-run-"));
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const output = "test-results/agent-edit-during-run";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [];
try {
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const project = app.store.insert(
        "project",
        projectSchema.parse({
          origin: `https://edit-${width}-${colorScheme}.example.test`,
        }),
      );
      const agent = app.store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          name: "Checkout tests",
          task: "Sign in with the email field.",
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
      // read deterministic. Saves use the real local HTTP handler.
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
      const task = page.locator("#f-task");
      const cost = page.locator("#f-maxCostDollars");
      await task.waitFor();
      assert.equal(await cost.isDisabled(), false);
      await page.getByText("Changes apply to the next run.").waitFor();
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
      await audit("running");
      await task.fill("Sign in with email and password together.");
      await cost.fill("0.50");
      const save = page.locator("#save-editor");
      if (width === 390) await save.tap();
      else {
        await save.focus();
        await page.keyboard.press("Enter");
      }
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      const saved = app.store.get("agent", agent.id);
      assert.equal(saved.task, "Sign in with email and password together.");
      assert.equal(saved.maxCostCents, 50);
      // The unfinished run keeps the settings it started with.
      assert.deepEqual(app.store.get("run", run.id), before);
      assert.equal(
        app.store.get("run", run.id).snapshot.agent.task,
        "Sign in with the email field.",
      );
      await page.reload();
      await page.evaluate((theme) => {
        document.documentElement.dataset.mode = theme;
      }, colorScheme);
      await edit.waitFor();
      await edit.click();
      await task.waitFor();
      assert.equal(
        await task.inputValue(),
        "Sign in with email and password together.",
      );
      await audit("saved");
      await context.close();
      app.store.update("run", run.id, { state: "stopped" });
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "node test/agent-edit-during-run-browser.ts",
        steps: [
          "Start a run and leave it unfinished",
          "Open Edit agent settings",
          "Change the task and projected cost limit, then save",
          "Check the agent saved the edit and the run snapshot is unchanged",
          "Reload and reopen the editor to confirm the saved task",
        ],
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
