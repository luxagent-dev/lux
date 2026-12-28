import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { checkPage, expectUI, uiPolicy } from "./ui-audit.mjs";
import { agentSchema, projectSchema } from "../src/domain.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-recovery-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const results: unknown[] = [];
await mkdir("artifacts/performance", { recursive: true });
try {
  for (const width of [390, 1440]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme,
      });
      const page = await context.newPage();
      const audit = async (state: string) => {
        const report = await checkPage(page, uiPolicy);
        const path = `artifacts/performance/recovery-ui-${width}-${colorScheme}-${state}.json`;
        await writeFile(path, JSON.stringify(report, null, 2));
        await expectUI(
          page,
          {
            attach: async (_name: string, attachment: { body: string }) =>
              writeFile(
                path.replace(".json", "-attachment.json"),
                attachment.body,
              ),
          },
          uiPolicy,
        );
      };
      let failed = true;
      await page.route("**/api/state*", (route) =>
        failed
          ? route.fulfill({
              status: 503,
              json: { error: "Connection unavailable." },
            })
          : route.continue(),
      );
      await page.goto(`${app.origin}/#agents`);
      await page
        .getByText("Connection unavailable.", { exact: true })
        .waitFor();
      await audit("state-error");
      failed = false;
      await page
        .getByRole("button", { name: "Try again", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Continue", exact: true })
        .waitFor();
      const open = async () => {
        await page.locator("#first-repository").fill("northwind/invoices");
        await page.locator("#first-repository-continue").click();
      };
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/chunks/investigation-*.js", async (route) => {
        await pending;
        await route.abort("internetdisconnected");
      });
      await open();
      await page
        .getByRole("button", { name: "Close New investigation", exact: true })
        .waitFor();
      await audit("loading");
      await page
        .getByRole("button", { name: "Close New investigation", exact: true })
        .click();
      assert(
        await page
          .getByRole("button", { name: "Continue", exact: true })
          .isVisible(),
      );
      await open();
      release();
      await page.getByRole("button", { name: "Reload", exact: true }).waitFor();
      await audit("chunk-error");
      await page.screenshot({
        path: `artifacts/performance/recovery-${width}-${colorScheme}.png`,
      });
      assert(
        await page
          .getByRole("button", { name: "Close New investigation", exact: true })
          .isVisible(),
      );
      await page.unroute("**/chunks/investigation-*.js");
      await page.getByRole("button", { name: "Reload", exact: true }).click();
      await page
        .getByRole("button", { name: "Continue", exact: true })
        .waitFor();
      await open();
      await page.getByLabel("Public repository address").waitFor();
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await page
        .getByRole("button", { name: "Close New investigation", exact: true })
        .click();
      results.push({
        width,
        colorScheme,
        stateRetry: true,
        pendingClose: true,
        failedChunkReload: true,
        editorRecovered: true,
      });
      await context.close();
    }
  }
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Recovery", origin: "https://example.test" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      name: "Draft recovery",
      task: "Check account access.",
      projectId: project.id,
    }),
  );
  const run = await app.runner.startRun(agent.id);
  app.store.update("run", run.id, { state: "running" });
  for (const width of [390, 1440]) {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
    });
    const page = await context.newPage();
    await page.route("**/chunks/trace-*.js", (route) =>
      route.abort("internetdisconnected"),
    );
    await page.goto(`${app.origin}/#run/${run.id}`);
    const draft = page.getByLabel("Instructions for agent");
    await draft.fill("Keep this unsent instruction.");
    await page.getByRole("tab", { name: "Activity", exact: true }).click();
    await page.getByRole("tab", { name: "Trace", exact: true }).click();
    await page.getByRole("button", { name: "Reload", exact: true }).waitFor();
    assert.equal(await draft.inputValue(), "Keep this unsent instruction.");
    await page.getByRole("tab", { name: "Findings", exact: true }).click();
    assert.equal(await draft.inputValue(), "Keep this unsent instruction.");
    await page.screenshot({
      path: `artifacts/performance/draft-recovery-${width}.png`,
    });
    results.push({ width, failedTracePreservesDraft: true });
    await context.close();
  }
  await writeFile(
    "artifacts/performance/recovery.json",
    JSON.stringify(results, null, 2),
  );
  console.log(results);
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
