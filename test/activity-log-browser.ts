import sharp from "sharp";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { agentSchema, projectSchema, type Activity } from "../src/domain.ts";
import { createLux } from "./local-server.ts";
import { seedRunState } from "./run-fixture.ts";
import { checkPage } from "./ui-audit.ts";

// The run Timeline is a live log: saved events in the order they happened,
// under the phase they ran in, with test-plan results on the line and the
// latest step marked while the run is active. Nothing here is simulated.
const directory = await mkdtemp(join(tmpdir(), "lux-activity-log-"));
const output = "test-results/activity-log";
await mkdir(output, { recursive: true });
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch();
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [];
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://example.com" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      name: "Checkout tester",
      mode: "first",
      projectId: project.id,
    }),
  );
  const run = await app.runner.startRun(agent.id);
  await seedRunState(app.store, run.id, "running");
  const shot = (path: string) =>
    app.store.insert("evidence", {
      runId: run.id,
      phase: "explore",
      kind: "browser",
      contextId: run.id,
      action: { action: "navigate" },
      observation: {
        url: `https://example.com${path}`,
        screenshot: { mediaType: "image/png", data: png },
      },
    });
  const cart = shot("/cart");
  const checkout = shot("/checkout");
  const request = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "http",
    contextId: run.id,
    action: { method: "POST", url: "https://example.com/api/coupons" },
    observation: { status: 500, body: "Coupon service failed" },
  });
  const event = (
    message: string,
    details: Omit<
      NonNullable<Activity["details"]>,
      "outcome" | "evidenceIds"
    > & { evidenceIds?: string[] },
  ) =>
    app.store.insert("event", {
      runId: run.id,
      message,
      details: { outcome: "recorded", evidenceIds: [], ...details },
    });
  event("Added to test plan: Apply a coupon at checkout", {
    tool: "coverage",
    phase: "explore",
    coverageStatus: "planned",
    description: "Apply a coupon at checkout",
  });
  event("Opened /cart", {
    tool: "browser",
    phase: "explore",
    evidenceIds: [cart.id],
  });
  event("Opened /checkout", {
    tool: "browser",
    phase: "explore",
    evidenceIds: [checkout.id],
  });
  event("POST /api/coupons returned HTTP 500", {
    tool: "http_request",
    phase: "explore",
    evidenceIds: [request.id],
  });
  event("Test passed: Change the shipping address", {
    tool: "coverage",
    phase: "explore",
    coverageStatus: "passed",
    description: "Change the shipping address",
  });
  event("Finding awaiting verification: Coupon applies twice", {
    tool: "report_finding",
    phase: "verify",
    description: "This finding has not yet been independently verified.",
  });
  event("Finding confirmed: Coupon applies twice", {
    tool: "verdict",
    phase: "verify",
    description: "Reproduced in 3 of 3 fresh sessions.",
  });
  event("Cleanup registration recorded.", {
    tool: "register_cleanup",
    phase: "cleanup",
  });
  for (const [key, status] of [
    ["address", "passed"],
    ["coupon", "bug"],
    ["guest", "blocked"],
    ["refund", "planned"],
  ] as const)
    app.store.insert("coverage", {
      runId: run.id,
      key,
      description: key,
      status,
      evidenceIds: [],
    });

  const openTimeline = async (page: Page) => {
    await page.goto(`${app.origin}/#run/${run.id}`);
    await page.getByRole("tab", { name: "Activity", exact: true }).click();
    const log = page.getByRole("region", { name: "Run activity" });
    await log.waitFor();
    return log;
  };

  for (const colorScheme of ["light", "dark"] as const)
    for (const width of [390, 1440]) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme,
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const log = await openTimeline(page);
      await page.evaluate(
        (mode) => (document.documentElement.dataset.mode = mode),
        colorScheme,
      );
      const time = page.locator(".activity-log-row[aria-current=step] time");
      await time.waitFor();
      const fg = await time.evaluate((el) => getComputedStyle(el).color);
      const image = await time.screenshot({
        animations: "disabled",
        style:
          ".activity-log-row time{-webkit-text-fill-color:transparent!important;}",
      });
      const stats = await sharp(image).stats();
      console.log(
        "DASHTIME",
        width,
        colorScheme,
        fg,
        JSON.stringify(stats.channels.map((c) => [c.min, c.max])),
      );

      // Phases appear once each, in the order the run moved through them.
      assert.deepEqual(
        await log.getByRole("heading", { level: 3 }).allInnerTexts(),
        ["Explore", "Verify", "Cleanup"],
      );
      // Oldest first, so the live end of the run is at the bottom.
      const rows = log.locator("[data-activity-row]");
      const text = await rows.allInnerTexts();
      assert.match(text[0]!, /Run queued\./);
      assert.match(text[1]!, /Added to test plan: Apply a coupon at checkout/);
      assert.match(text.at(-1)!, /Cleanup registration recorded\./);
      // Consecutive browser and network actions fold into one row that shows
      // the pages the agent saw.
      const group = rows.filter({ hasText: "3 browser and network actions" });
      assert.equal(await group.count(), 1);
      assert.equal(
        await group.getByRole("link", { name: /Open screenshot of/ }).count(),
        2,
      );
      assert.equal(
        await group
          .getByRole("link", { name: "Open screenshot of /cart" })
          .getAttribute("href"),
        `/api/evidence/${cart.id}/screenshot`,
      );
      // Results carry their status as words, not only as a color.
      assert.equal(
        await rows
          .filter({ hasText: "Test passed: Change the shipping address" })
          .getAttribute("data-tone"),
        "passed",
      );
      assert.equal(
        await rows
          .filter({ hasText: "Finding confirmed: Coupon applies twice" })
          .getAttribute("data-tone"),
        "bug",
      );
      // The newest step is the one in progress while the run is active.
      assert.equal(
        await rows.last().getAttribute("aria-current"),
        "step",
        "The latest step must be marked current while the run is active",
      );
      assert.equal(await log.locator('[aria-current="step"]').count(), 1);
      // The test plan totals sit above the log.
      const totals = page.getByRole("list", { name: "Test plan results" });
      assert.deepEqual(await totals.getByRole("listitem").allTextContents(), [
        "1 passed",
        "1 found a bug",
        "1 blocked",
        "1 planned",
      ]);
      // Details and evidence still open from the row.
      await rows
        .filter({ hasText: "Finding confirmed" })
        .getByRole("button", { name: "Details", exact: true })
        .click();
      await log.getByText("Reproduced in 3 of 3 fresh sessions.").waitFor();
      await group
        .getByRole("button", { name: "3 browser and network actions" })
        .click();
      await log
        .getByText("POST /api/coupons returned HTTP 500", { exact: true })
        .waitFor();
      reports.push({
        width,
        colorScheme,
        state: "running",
        ...(await checkPage(page, policy)),
      });
      await page.screenshot({
        path: `${output}/running-${colorScheme}-${width}.png`,
        fullPage: true,
      });
      // Nothing sits past the right edge of a phone screen.
      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      );
      assert.equal(overflow, false, `Horizontal overflow at ${width}px`);
      assert.deepEqual(errors, []);
      await page.close();
    }

  // A finished run has no step in progress.
  await seedRunState(app.store, run.id, "completed");
  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
  });
  const log = await openTimeline(page);
  await log.locator("[data-activity-row]").last().waitFor();
  assert.equal(await log.locator('[aria-current="step"]').count(), 0);
  await page.screenshot({
    path: `${output}/completed-1440.png`,
    fullPage: true,
  });
  await page.close();

  const findings = reports.flatMap(
    (report) => (report as { findings: unknown[] }).findings,
  );
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "node test/activity-log-browser.ts",
        checked: reports.map((report) => {
          const { width, colorScheme, state } = report as Record<
            string,
            unknown
          >;
          return { width, colorScheme, state };
        }),
        expected:
          "Explore, Verify and Cleanup headings; oldest-first rows; one folded group of 3 actions with 2 screenshots; latest row current while running and none when completed; test plan totals 1/1/1/1",
        result: "passed",
        uiFindings: findings,
      },
      null,
      2,
    ),
  );
  assert.deepEqual(findings, [], JSON.stringify(findings, null, 2));
  console.log(`Activity log checks passed. Evidence in ${output}.`);
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
