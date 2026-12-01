import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { setupSchema } from "../src/domain.ts";
import { COST_LIMIT_OVERAGE, COST_LIMIT_STOP } from "../src/run-cost-copy.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-start-browser-"));
const output = "test-results/start-craft";
await mkdir(output, { recursive: true });
process.env.OPENAI_API_KEY = "offline-test-not-real";
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch();
const receipts: unknown[] = [];
try {
  for (const width of [320, 390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 960 },
        colorScheme,
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      const input = setupSchema.parse({
        project: {
          origin: `https://target-${width}-${colorScheme}.example.test`,
        },
        agent: {
          name: "Dailyo",
          task: "Find reproducible bugs.",
          maxCostCents: 100,
        },
      });
      const project = app.store.insert("project", input.project);
      const agent = app.store.insert("agent", {
        ...input.agent,
        projectId: project.id,
      });
      let ready = false;
      let starts = 0;
      await page.route("**/api/agents/*/preflight", async (route) => {
        const response = await route.fetch();
        const result = await response.json();
        await route.fulfill({
          json: {
            ...result,
            ready,
            checks: [
              {
                label: "Projected cost limit",
                status: "pass",
                detail: "$1.00",
              },
              {
                label: "OpenAI access",
                status: ready ? "pass" : "fail",
                detail: ready
                  ? "Ready"
                  : "Add an OpenAI key in account settings.",
              },
              {
                label: "Target access",
                status: "warning",
                detail: "The target may permit browser access.",
              },
            ],
          },
        });
      });
      await page.route("**/api/agents/*/runs", async (route) => {
        starts++;
        await route.continue();
      });
      const capture = async (state: string) => {
        await page.mouse.move(0, 0);
        const name = `${width}-${colorScheme}-${state}`;
        await page.screenshot({
          path: `${output}/${name}.png`,
          fullPage: true,
        });
        receipts.push({
          width,
          colorScheme,
          actualTheme: await page.locator("html").getAttribute("data-mode"),
          state,
        });
      };
      await page.goto(`${app.origin}/#agent/${agent.id}`);
      await page
        .getByRole("button", { name: "Edit agent settings", exact: true })
        .click();
      await page.getByLabel("Projected cost limit (USD)").waitFor();
      assert(
        await page.getByText(COST_LIMIT_STOP, { exact: true }).isVisible(),
      );
      assert(
        await page.getByText(COST_LIMIT_OVERAGE, { exact: true }).isVisible(),
      );
      await capture("limits");
      await page
        .locator("#editor")
        .getByRole("button", { name: "Cancel", exact: true })
        .click();
      await page.getByRole("button", { name: "Run now", exact: true }).click();
      await page.locator("#preflight-dialog").waitFor();
      assert.equal(await page.locator(".preflight-check.pass").count(), 0);
      assert.equal(starts, 0);
      await capture("blocked");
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
      assert.equal(starts, 1, "One intent must create one start request");
      assert(await page.locator("#preflight-dialog").isHidden());
      assert.equal(
        app.store.list("run").filter((run) => run.agentId === agent.id).length,
        1,
      );
      assert(
        await page
          .locator('svg[role="status"] circle:has(animate)')
          .evaluateAll((elements) =>
            elements.every(
              (el) => getComputedStyle(el).visibility === "hidden",
            ),
          ),
      );
      await capture("running");
      await context.close();
    }
  await writeFile(
    `${output}/browser-journey.json`,
    JSON.stringify({ passed: true, paidCalls: 0, receipts }, null, 2),
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
