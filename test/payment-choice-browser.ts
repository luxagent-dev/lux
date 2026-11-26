import { seedRunState } from "./run-fixture.ts";
import { checkPage } from "./ui-audit.ts";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-native-payment-"));
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const output = "test-results/native-payment";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [];
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({
      origin: "https://example.com",
      name: "Native payment",
    }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id, name: "Native tester" }),
  );
  const run = await app.runner.startRun(agent.id);
  app.store.update("run", run.id, { execution: "openai_hosted" });
  await seedRunState(app.store, run.id, "completed");
  const page = await browser.newPage();
  let starts = 0;
  let purchases = 0;
  await page.route("**/api/state*", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      json: {
        ...(await response.json()),
        hosted: true,
        prepaid: false,
        keyPresent: true,
        ready: true,
      },
    });
  });
  await page.route("**/api/agents/*/preflight", (route) =>
    route.fulfill({
      json: {
        ready: true,
        model: "gpt-6.2-sol",
        checks: [
          {
            label: "OpenAI access",
            status: "pass",
            detail: "Your key is ready.",
          },
        ],
        reservation: {
          minutes: 25,
          actions: 0,
          maxCostCents: 25,
          remainingAfterRun: 1000,
        },
      },
    }),
  );
  await page.route("**/api/agents/*/runs", async (route) => {
    const body = route.request().postDataJSON();
    assert.notEqual(body.paymentMethod, "prepaid");
    starts++;
    await seedRunState(app.store, run.id, "queued");
    await route.fulfill({ json: app.store.get("run", run.id) });
  });
  await page.route("**/api/account/billing", (route) =>
    route.fulfill({
      json: {
        enabled: false,
        availableUsdMicros: 1250000,
        purchases: [{ id: "old-purchase", amount_cents: 500, state: "paid" }],
      },
    }),
  );
  await page.route("**/api/account/billing/checkout", (route) => {
    purchases++;
    return route.fulfill({
      status: 410,
      json: { error: "Prepaid purchases have been removed." },
    });
  });
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 960 });
    await page.goto(`${app.origin}/?billing=setup`);
    const dialog = page.getByRole("dialog");
    await dialog
      .getByRole("heading", { name: "Past credits", exact: true })
      .waitFor();
    await dialog.getByText("Credit balance: $1.25", { exact: true }).waitFor();
    assert.equal(
      await dialog
        .getByRole("button", { name: /pay|checkout|add card/i })
        .count(),
      0,
    );
    const report = await checkPage(page, policy);
    reports.push({ width, ...report });
    assert.deepEqual(report.findings, []);
    await page.screenshot({
      path: `${output}/history-${width}.png`,
      fullPage: true,
    });
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
  }
  assert.equal(purchases, 0);
  // Native preflight and the public POST consume the customer key, with no payment picker.
  await page.goto(`${app.origin}/#agent/${agent.id}`);
  await page.getByRole("button", { name: "Run now", exact: true }).click();
  await page.waitForURL(`**/#run/${run.id}`);
  assert.equal(starts, 1);
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        paymentMethod: "customer_key",
        starts,
        purchases,
        readOnlyHistory: true,
        reports,
      },
      null,
      2,
    ),
  );
} finally {
  for (const context of browser.contexts())
    for (const page of context.pages())
      await page.unrouteAll({ behavior: "wait" });
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
