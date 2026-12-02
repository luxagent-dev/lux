import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { seedRunState } from "./run-fixture.ts";
import { checkPage } from "./ui-audit.ts";

// Failure cases: a read error restarts itself through a changed callback;
// visibility refresh bypasses revisions or misses changes; navigation during
// a state/agent read starts obsolete dependent reads or loses workspace data.
const directory = await mkdtemp(join(tmpdir(), "lux-dashboard-requests-"));
const output = "test-results/dashboard-requests";
await mkdir(output, { recursive: true });
process.env.OPENAI_API_KEY = "offline-test-not-real";
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipts: Record<string, unknown>[] = [];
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
    severity: "medium",
    surface: "https://example.test/addresses",
    expected: "The address persists.",
    actual: "The address disappears.",
    steps: "Save an address and reload.",
    basis: "The form offers to save the address.",
    evidenceIds: [],
    fingerprint: "dashboard-requests",
  });
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme,
        reducedMotion: "reduce",
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      let reads = 0;
      await page.route(`**/api/findings/${finding.id}/read`, (route) => {
        reads++;
        return route.fulfill({
          status: reads <= 20 ? 503 : 200,
          json:
            reads <= 20
              ? { error: "Read status interrupted." }
              : { readAt: new Date().toISOString() },
        });
      });
      await page.goto(`${app.origin}/#finding/${finding.id}`);
      await page
        .getByRole("heading", { name: finding.title, exact: true })
        .waitFor();
      await page
        .getByText("Read status interrupted.", { exact: true })
        .waitFor();
      await page.waitForTimeout(200);
      receipts.push({ case: "read failure", width, colorScheme, reads });

      const stateUrls: string[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/state")
          stateUrls.push(request.url());
      });
      await page.goto(`${app.origin}/#agents`);
      await page.getByText(agent.name, { exact: true }).first().waitFor();
      await page.waitForLoadState("networkidle");
      stateUrls.length = 0;
      const visible = () =>
        page.evaluate(() => {
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            get: () => "visible",
          });
          document.dispatchEvent(new Event("visibilitychange"));
        });
      const unchangedResponse = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/api/state",
      );
      await visible();
      const unchanged = await (await unchangedResponse).json();
      await page.waitForLoadState("networkidle");
      receipts.push({
        case: "unchanged visibility",
        width,
        colorScheme,
        conditional: new URL(stateUrls[0]!).searchParams.has("revision"),
        unchanged: unchanged.unchanged === true,
      });
      app.store.update("agent", agent.id, { name: "Updated checkout" });
      const changedResponse = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/api/state",
      );
      await visible();
      await changedResponse;
      await page
        .getByText("Updated checkout", { exact: true })
        .first()
        .waitFor();
      app.store.update("agent", agent.id, { name: agent.name });

      let releaseState!: () => void;
      let stateStarted!: () => void;
      const started = new Promise<void>((resolve) => (stateStarted = resolve));
      const held = new Promise<void>((resolve) => (releaseState = resolve));
      let hold = true;
      const obsolete: string[] = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (
          path === `/api/agents/${agent.id}` ||
          path === `/api/projects/${project.id}`
        )
          obsolete.push(path);
      });
      await page.route("**/api/state*", async (route) => {
        if (hold) {
          hold = false;
          stateStarted();
          await held;
        }
        await route.continue();
      });
      await page.evaluate((id) => {
        location.hash = `agent/${id}`;
      }, agent.id);
      await started;
      await page.evaluate(() => {
        location.hash = "agents";
      });
      await page.waitForFunction(
        () =>
          location.hash === "#agents" &&
          !document.querySelector(".agent-detail-grid"),
      );
      releaseState();
      await page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/api/state",
      );
      await page.getByText(agent.name, { exact: true }).first().waitFor();
      await page.waitForTimeout(100);
      receipts.push({ case: "abandoned agent", width, colorScheme, obsolete });
      const report = await checkPage(page, policy);
      await writeFile(
        `${output}/${width}-${colorScheme}.json`,
        JSON.stringify(report, null, 2),
      );
      assert.deepEqual(report.findings, []);
      assert.deepEqual(errors, []);
      await page.close();
    }
  await writeFile(`${output}/receipt.json`, JSON.stringify(receipts, null, 2));
  for (const receipt of receipts) {
    if (receipt.case === "read failure") assert.equal(receipt.reads, 1);
    if (receipt.case === "unchanged visibility") {
      assert.equal(receipt.conditional, true);
      assert.equal(receipt.unchanged, true);
    }
    if (receipt.case === "abandoned agent")
      assert.deepEqual(receipt.obsolete, []);
  }
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
