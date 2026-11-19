import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-feed-"));
const output = "test-results/bug-feed";
await mkdir(output, { recursive: true });
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch();
const lintBin = execFileSync(
  "npm",
  ["exec", "--yes", "--package=lintapple@0.1.17", "--", "which", "lintapple"],
  { encoding: "utf8" },
).trim();
const { checkPage } = await import(
  resolve(dirname(realpathSync(lintBin)), "../src/index.js")
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports = [];
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://example.com" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({ mode: "first", projectId: project.id }),
  );
  const run = await app.runner.startRun(agent.id);
  app.store.update("run", run.id, { state: "completed" });
  const evidence = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "agent_report",
    contextId: run.id,
    action: { action: "Save and reload" },
    observation: { body: "Apartment 4B is absent after reload." },
  });
  const finding = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Apartment number disappears after saving",
    impact: "Customers cannot save a complete delivery address.",
    suggestedFix: "Persist the apartment field when saving an address.",
    severity: "medium",
    surface: "https://example.com/addresses",
    expected: "Apartment 4B remains after reload.",
    actual: "The apartment field is empty after reload.",
    steps: "Save apartment 4B and reload.",
    basis: "Observed twice.",
    evidenceIds: [evidence.id],
    status: "suspected",
    fingerprint: "apartment",
  });
  app.store.insert("finding", {
    ...finding,
    title: "Unproven suggestion",
    impact: undefined,
    evidenceIds: [],
  });
  for (const width of [390, 1440])
    for (const colorScheme of ["dark", "light"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme,
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(app.origin);
      await page.getByRole("heading", { name: finding.title }).waitFor();
      assert.equal(await page.locator(".bug-feed-item").count(), 1);
      assert.equal(await page.getByText("Unproven suggestion").count(), 0);
      assert(
        await page.getByText(finding.impact!, { exact: true }).isVisible(),
      );
      assert(
        await page
          .getByText(finding.suggestedFix!, { exact: true })
          .isVisible(),
      );
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        ),
        false,
      );
      const report = await checkPage(page, policy);
      reports.push({ width, colorScheme, ...report });
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}.png`,
        fullPage: true,
        animations: "disabled",
      });
      await page
        .getByRole("link", { name: "View evidence", exact: true })
        .click();
      await page.getByText(finding.steps, { exact: true }).waitFor();
      assert.deepEqual(errors, []);
      await page.close();
    }
  await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
  assert(
    reports.every((report) => report.findings.length === 0),
    "See test-results/bug-feed/report.json for UI policy findings.",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
