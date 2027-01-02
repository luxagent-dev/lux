import { releaseCases } from "../scripts/test-cases.mjs";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { createLux } from "./local-server.ts";
import { seedRunState } from "./run-fixture.ts";
import { checkPage } from "./ui-audit.ts";

// Someone watches a long test while it runs. Failure cases: each poll downloads
// the whole run again, so it grows with the run; new activity, screenshots or
// findings do not appear; the page shows an error or breaks its layout.
const directory = await mkdtemp(join(tmpdir(), "lux-run-page-updates-"));
const output = "test-results/run-page-updates";
await mkdir(output, { recursive: true });
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch();
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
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
  const action = (path: string, screenshot = false) => {
    const saved = app.store.insert("evidence", {
      runId: run.id,
      phase: "explore",
      kind: "browser",
      contextId: run.id,
      action: { action: "navigate" },
      observation: {
        url: `https://example.com${path}`,
        body: "x".repeat(400),
        ...(screenshot
          ? { screenshot: { mediaType: "image/png" as const, data: png } }
          : {}),
      },
    });
    app.store.insert("event", {
      runId: run.id,
      message: `Opened ${path}`,
      details: {
        tool: "browser",
        phase: "explore",
        outcome: "recorded",
        evidenceIds: [saved.id],
      },
    });
    return saved;
  };
  // Real actions are seconds apart; keep each in its own millisecond.
  for (let i = 0; i < 300; i++) {
    action(`/products/${i}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }

  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.clock.install();
  const reads: { update: boolean; bytes: number }[] = [];
  page.on("response", async (response) => {
    const url = new URL(response.url());
    // An agent's latest result, read once ahead of a visit to the agent, is
    // not the run page reading its run.
    if (url.pathname === `/api/runs/${run.id}` && !url.searchParams.has("view"))
      reads.push({
        update: url.searchParams.has("after"),
        bytes: (await response.body()).length,
      });
  });
  await page.goto(`${app.origin}/#run/${run.id}`);
  await page.getByRole("tab", { name: "Activity", exact: true }).click();
  const log = page.getByRole("region", { name: "Run activity" });
  await log.getByText("300 browser and network actions").first().waitFor();
  const fullRead = reads.at(-1)!;
  assert.equal(fullRead.update, false);

  // The agent opens a page, saves a screenshot and reports a finding.
  const refunds = action("/refunds", true);
  app.store.insert("event", {
    runId: run.id,
    message: "Test passed: Start a refund",
    details: {
      tool: "coverage",
      phase: "explore",
      outcome: "recorded",
      evidenceIds: [],
      coverageStatus: "passed",
      description: "Start a refund",
    },
  });
  app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Refund button does nothing",
    severity: "high",
    surface: "https://example.com/refunds",
    expected: "A refund starts.",
    actual: "Nothing happens.",
    steps: "Open refunds and press Refund.",
    basis: "The page offers refunds.",
    verification: "Reproduced in a fresh session.",
    evidenceIds: [refunds.id],
    status: "confirmed",
    fingerprint: "refund-button",
  });
  const before = reads.length;
  await page.clock.runFor(5000);
  await log.getByText("301 browser and network actions").first().waitFor();
  await log.getByText("Test passed: Start a refund").first().waitFor();
  await log
    .getByRole("link", { name: "Open screenshot of /refunds" })
    .first()
    .waitFor();
  const updates = reads.slice(before);
  assert(updates.length >= 1, "The page did not ask for an update.");
  assert(
    updates.every((read) => read.update),
    "A live update read the whole run again.",
  );
  const updateBytes = Math.max(...updates.map((read) => read.bytes));
  assert(
    updateBytes * 5 < fullRead.bytes,
    `Update sent ${updateBytes} of ${fullRead.bytes} bytes`,
  );
  await page.getByRole("tab", { name: "Findings", exact: true }).click();
  await page.getByText("Refund button does nothing").first().waitFor();
  assert.deepEqual(errors, []);
  await page.close();

  // The run page looks the same as before at phone and desktop widths.
  const reports: unknown[] = [];
  for (const [colorScheme, width] of releaseCases(
    ["light", "dark"] as const,
    [390, 1440],
  )) {
    const view = await browser.newPage({
      viewport: { width, height: 960 },
      colorScheme,
    });
    await view.goto(`${app.origin}/#run/${run.id}`);
    await view.getByRole("tab", { name: "Activity", exact: true }).click();
    await view
      .getByRole("region", { name: "Run activity" })
      .getByText("Test passed: Start a refund")
      .first()
      .waitFor();
    reports.push({
      width,
      colorScheme,
      ...(await checkPage(view, policy)),
    });
    await view.screenshot({
      path: `${output}/run-${colorScheme}-${width}.png`,
    });
    assert.equal(
      await view.evaluate(
        () =>
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      ),
      false,
      `Horizontal overflow at ${width}px`,
    );
    await view.close();
  }
  const findings = reports.flatMap(
    (report) => (report as { findings: unknown[] }).findings,
  );
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "node test/run-page-updates-browser.ts",
        savedActions: 301,
        fullReadBytes: fullRead.bytes,
        updateBytes,
        shownAfterUpdate: [
          "301 browser and network actions",
          "Test passed: Start a refund",
          "Open screenshot of /refunds",
          "Refund button does nothing",
        ],
        checked: reports.map((report) => {
          const { width, colorScheme } = report as Record<string, unknown>;
          return { width, colorScheme };
        }),
        uiFindings: findings,
      },
      null,
      2,
    ) + "\n",
  );
  assert.deepEqual(findings, []);
  console.log("Run page update checks passed.");
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
