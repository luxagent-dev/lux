import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { seedRunState } from "./run-fixture.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";

// Failure cases: the workspace ignores the system color scheme or misses a
// live change; a token resolves to unreadable contrast in one theme; a page
// renders type or spacing outside ui-policy.json at phone or desktop width.
const directory = await mkdtemp(join(tmpdir(), "lux-design-system-"));
const output = "test-results/design-system";
await mkdir(output, { recursive: true });
process.env.OPENAI_API_KEY = "offline-test-not-real";
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch();
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipts: Record<string, unknown>[] = [];
const canvas = { light: "rgb(255, 255, 255)", dark: "rgb(12, 12, 12)" };

async function theme(page: Page) {
  return page.evaluate(() => ({
    mode: document.documentElement.dataset.mode,
    canvas: getComputedStyle(document.body).backgroundColor,
  }));
}

try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://example.test" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id, name: "Checkout" }),
  );
  const run = await app.runner.startRun(agent.id);
  await seedRunState(app.store, run.id, "completed");
  const finding = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Address is lost after saving",
    status: "suspected",
    severity: "high",
    surface: "https://example.test/addresses",
    expected: "The address persists.",
    actual: "The address disappears.",
    steps: "Save an address and reload.",
    basis: "The form offers to save the address.",
    evidenceIds: [],
    fingerprint: "design-system",
  });
  const routes = [
    ["agents", "#agents"],
    ["agent", `#agent/${agent.id}`],
    ["runs", "#runs"],
    ["run", `#run/${run.id}`, ".run-outcome-heading"],
    ["findings", "#findings", ".finding-list:not(.pending) .finding-list-row"],
    ["finding", `#finding/${finding.id}`],
    ["reviews", "#reviews"],
    ["usage", "#usage"],
  ] as readonly (readonly [string, string, string?])[];

  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme,
        reducedMotion: "reduce",
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      for (const [name, hash, ready] of routes) {
        await page.goto(`${app.origin}/${hash}`);
        await page.locator("main h1").first().waitFor();
        if (ready) await page.locator(ready).waitFor();
        await page.waitForLoadState("networkidle");
        // Deferred views show a loading status first; check the loaded view.
        await page.waitForFunction(
          () =>
            !document.querySelector('[role="status"][aria-label="Loading"]'),
        );
        const rendered = await theme(page);
        assert.deepEqual(
          rendered,
          { mode: colorScheme, canvas: canvas[colorScheme] },
          `${name} follows the ${colorScheme} system scheme`,
        );
        // Tall enough that the bar with a finding's actions covers none of it.
        if (name === "finding")
          await page.setViewportSize({ width, height: 2400 });
        const report = await checkPage(page, policy);
        const contrastProof = await reviewUnmeasuredContrast(
          page,
          report.findings,
        );
        const measured = new Set(contrastProof.map((proof) => proof.selector));
        const file = `${output}/${name}-${width}-${colorScheme}`;
        await writeFile(
          `${file}.json`,
          JSON.stringify({ ...report, contrastProof }, null, 2),
        );
        await page.setViewportSize({ width, height: 960 });
        await page.screenshot({ path: `${file}.png`, fullPage: true });
        receipts.push({
          page: name,
          route: hash,
          width,
          colorScheme,
          ...rendered,
          findings: report.findings.length,
        });
        assert.deepEqual(
          report.findings.filter((finding) => !measured.has(finding.selector)),
          [],
          `${name} at ${width}px in ${colorScheme} has UI findings; see ${file}.json`,
        );
      }

      // A system change applies at once, without a reload.
      const other = colorScheme === "light" ? "dark" : "light";
      await page.emulateMedia({ colorScheme: other });
      await page.waitForFunction(
        ([mode, color]) =>
          document.documentElement.dataset.mode === mode &&
          getComputedStyle(document.body).backgroundColor === color,
        [other, canvas[other]] as const,
      );
      assert.deepEqual(await theme(page), {
        mode: other,
        canvas: canvas[other],
      });
      receipts.push({
        case: "live scheme change",
        width,
        from: colorScheme,
        to: other,
      });
      assert.deepEqual(errors, []);
      await page.close();
    }
} finally {
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "node test/design-system-browser.ts",
        policy: "ui-policy.json",
        expected:
          "Every page follows the system color scheme and has no Lintapple findings at 390px and 1440px in light and dark.",
        cases: receipts,
      },
      null,
      2,
    ) + "\n",
  );
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
