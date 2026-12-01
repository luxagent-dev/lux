import { repairSettingsSchema } from "../src/repair-plan.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { checkPage } from "./ui-audit.ts";
const output = "test-results/finding-reading";
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), "lux-finding-reading-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch();
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [];
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({
      name: "Stripe documentation",
      origin: "https://docs.stripe.com",
    }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id }),
  );
  const run = await app.runner.startRun(agent.id);
  app.store.update("run", run.id, { state: "completed" });
  const surface =
    "https://docs.stripe.com/api/invoices/create?lang=node&example=" +
    "a".repeat(220);
  const finding = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Invoice example leaves automatic tax disabled when copied",
    status: "confirmed",
    severity: "medium",
    surface,
    expected: "The example enables automatic_tax before creating an invoice.",
    actual: "The copied example leaves automatic_tax disabled.",
    steps:
      "1. Open https://docs.stripe.com/api/invoices/create?lang=node 2. Copy the Node.js example. 3. Create an invoice with automatic_tax enabled.",
    suggestedFix: "Set automatic_tax before calling stripe.invoices.create().",
    evidenceIds: [],
    basis: "Observed in the copied documentation sample.",
    fingerprint: "invoice-tax-example",
  });
  for (const width of [320, 390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme,
        permissions: ["clipboard-read", "clipboard-write"],
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      await page.route("**/api/projects/*/repairs", (route) =>
        route.fulfill({
          json: {
            settings: repairSettingsSchema.parse({ enabled: false }),
            attempts: [],
            reviewUrl: null,
          },
        }),
      );
      await page.route("**/api/deployments/github", (route) =>
        route.fulfill({ json: { installations: [] } }),
      );
      await page.goto(`${app.origin}/#finding/${finding.id}`);
      await page
        .getByRole("heading", { name: finding.title, exact: true })
        .waitFor();
      await page.locator(".finding-content").waitFor();
      assert.equal(await page.locator("ol.reproduction-steps > li").count(), 3);
      assert(
        await page
          .locator(".finding-content code")
          .allTextContents()
          .then(
            (values) =>
              values.includes("automatic_tax") &&
              values.includes("stripe.invoices.create()"),
          ),
      );
      const location = page.locator(".finding-location");
      assert.equal(
        await location.getByRole("link").getAttribute("href"),
        surface,
      );
      assert.equal(
        await location.getByRole("link").getAttribute("target"),
        "_blank",
      );
      assert.equal(
        await page
          .locator("ol.reproduction-steps")
          .getByRole("link")
          .getAttribute("href"),
        "https://docs.stripe.com/api/invoices/create?lang=node",
      );
      await location
        .getByRole("button", { name: "Copy link", exact: true })
        .click();
      assert.equal(
        await page.evaluate(() => navigator.clipboard.readText()),
        surface,
      );
      await page
        .getByRole("heading", { name: finding.title, exact: true })
        .click();
      const header = (await page.locator(".app-header").boundingBox())!;
      const back = (await page.locator(".app-header .back").boundingBox())!;
      assert(
        Math.abs(back.y + back.height / 2 - header.y - header.height / 2) <= 1,
        "The back link is vertically centered.",
      );
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        "The finding stays within the phone viewport.",
      );
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}.png`,
        fullPage: true,
      });
      const report = await checkPage(page, policy);
      reports.push({ width, colorScheme, ...report });
      assert.deepEqual(report.findings, []);
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}.png`,
        fullPage: true,
      });
      await context.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        synthetic: true,
        command:
          "node --import ./test/offline-openai.ts test/finding-reading-browser.ts",
        reports,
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
