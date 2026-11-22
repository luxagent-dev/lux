import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { createLux } from "./local-server.ts";
import { seedRunState } from "./run-fixture.ts";
import { checkPage } from "./ui-audit.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-run-review-"));
const output = "test-results/run-review";
await mkdir(output, { recursive: true });
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch();
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [];
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://example.com" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      name: "Checkout smoke test",
      mode: "first",
      projectId: project.id,
    }),
  );
  const run = await app.runner.startRun(agent.id);
  await seedRunState(app.store, run.id, "completed");
  const evidence = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "http",
    contextId: run.id,
    action: { method: "POST", url: "https://example.com/orders" },
    observation: { status: 500, body: "Order creation failed" },
  });
  const finding = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Checkout fails for returning customers",
    impact: "Customers using a saved address cannot place an order.",
    suggestedFix: "Resolve the saved address before creating the order.",
    severity: "high",
    surface: "https://example.com/checkout",
    expected: "An order is created.",
    actual: "Order creation returns 500.",
    steps: "Sign in, select a saved address, and place an order.",
    basis: "The checkout offers saved addresses.",
    verification: "Reproduced in a fresh session.",
    evidenceIds: [evidence.id],
    status: "confirmed",
    fingerprint: "saved-address",
  });
  app.store.insert("finding", {
    ...finding,
    title: "Cart total does not update",
    severity: "medium",
    fingerprint: "cart-total",
  });
  app.store.insert("finding", {
    ...finding,
    title: "Coupon may be ignored",
    status: "suspected",
    fingerprint: "coupon",
  });
  for (const width of [390, 1440]) {
    const page = await browser.newPage({
      viewport: { width, height: 960 },
      colorScheme: "dark",
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${app.origin}/#run/${run.id}`);
    await page
      .getByRole("heading", { name: "2 confirmed bugs", exact: true })
      .waitFor();
    assert.equal(
      await page
        .getByRole("heading", { name: "Coupon may be ignored" })
        .count(),
      0,
    );
    await page
      .getByRole("button", { name: "1 observation awaiting verification" })
      .click();
    await page
      .getByRole("heading", { name: "Coupon may be ignored" })
      .waitFor();
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      false,
    );
    assert.equal(await page.getByRole("tab").count(), 2);
    await page.getByRole("tab", { name: "Activity", exact: true }).click();
    await page.getByRole("tab", { name: "Evidence", exact: true }).click();
    await page.getByRole("tab", { name: "Trace", exact: true }).click();
    await page.locator(".trace-workspace").waitFor();
    reports.push({ width, state: "trace", ...(await checkPage(page, policy)) });
    await page
      .getByRole("button", { name: "Run details", exact: true })
      .click();
    await page.getByRole("heading", { name: "Task", exact: true }).waitFor();
    await page.getByRole("tab", { name: "Findings", exact: true }).click();
    const report = await checkPage(page, policy);
    reports.push({ width, ...report });
    await page.screenshot({
      path: `${output}/outcome-${width}.png`,
      fullPage: true,
    });
    assert.deepEqual(errors, []);
    await page.close();
  }
  await app.store.remove("finding", finding.id);
  for (const item of app.store.list("finding"))
    await app.store.remove("finding", item.id);
  const page = await browser.newPage();
  await page.goto(`${app.origin}/#run/${run.id}`);
  await page
    .getByRole("heading", { name: "No confirmed bugs found", exact: true })
    .waitFor();
  await page.close();
  await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
  assert(
    reports.every((report: any) => report.findings.length === 0),
    "See run-review/report.json",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
