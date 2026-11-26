import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { CostReport } from "../web/model.ts";
import { createLux } from "./local-server.ts";
import { seedRunState } from "./run-fixture.ts";
import { checkPage } from "./ui-audit.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-run-cost-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch();
const output = "test-results/run-cost";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: any[] = [];
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://example.com" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      name: "Checkout test",
      mode: "first",
      projectId: project.id,
    }),
  );
  const run = await app.runner.startRun(agent.id);
  await seedRunState(app.store, run.id, "completed");
  const known: CostReport = {
    currency: "USD",
    status: "estimated",
    model: { estimatedMicros: 1420000, payer: "customer" },
    worker: { estimatedMicros: 180000, payer: "lux", chargedMinutes: 8 },
    sandbox: { estimatedMicros: 240000, payer: "lux" },
    totalEstimatedMicros: 1840000,
    tokens: { input: 18420, cachedInput: 12800, output: 3190 },
    modelUsage: [],
    workerAttempts: [],
    unknown: [],
    meteringUnknown: false,
    budgetMicros: 5000000,
    budgetKind: "projected",
  };
  for (const width of [390, 1440])
    for (const state of ["estimated", "unknown", "charged"] as const) {
      const page = await browser.newPage({ viewport: { width, height: 960 } });
      const cost: CostReport =
        state === "charged"
          ? {
              ...known,
              prepaid: {
                reservedMicros: 5000000,
                chargedMicros: 1840000,
                uncoveredMicros: 0,
                settledAt: new Date().toISOString(),
              },
            }
          : state === "unknown"
            ? { ...known, status: "incomplete", meteringUnknown: true }
            : known;
      await page.route(`**/api/runs/${run.id}`, async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), cost },
        });
      });
      await page.goto(`${app.origin}/#run/${run.id}`);
      await page
        .getByRole("button", { name: "Cost breakdown", exact: true })
        .waitFor();
      const summary = page.getByRole("region", {
        name: "Run cost summary",
        exact: true,
      });
      await summary
        .getByText(
          state === "charged"
            ? "Charged $1.84"
            : state === "unknown"
              ? "Cost unknown"
              : "Estimated cost $1.84",
          { exact: true },
        )
        .waitFor();
      assert.equal(await page.locator(".run-cost-card").count(), 0);
      reports.push({
        width,
        state,
        expanded: false,
        ...(await checkPage(page, policy)),
      });
      await page
        .getByRole("button", { name: "Cost breakdown", exact: true })
        .click();
      await page
        .getByRole("heading", {
          name: state === "charged" ? "Run charge" : "Run cost estimate",
          exact: true,
        })
        .waitFor();
      reports.push({
        width,
        state,
        expanded: true,
        ...(await checkPage(page, policy)),
      });
      await page.screenshot({
        path: `${output}/${width}-${state}.png`,
        fullPage: true,
      });
      await page.close();
    }
  await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
  assert(
    reports.every((report) => !report.findings.length),
    "See run-cost/report.json",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
