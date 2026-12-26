import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { seedRunState } from "./run-fixture.ts";
import { checkPage } from "./ui-audit.ts";

// Failure cases: requests for intermediate keystrokes, duplicate first pages,
// pagination replacing the latest result, failed shared reads blocking retries,
// and a workspace revision reusing an obsolete response.
const directory = await mkdtemp(join(tmpdir(), "lux-history-requests-"));
const output = "test-results/history-requests";
await mkdir(output, { recursive: true });
process.env.OPENAI_API_KEY = "offline-test-not-real";
const app = await createLux({
  directory,
  worker: false,
  port: 0,
  boundedHistory: true,
});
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
  const original = await app.runner.startRun(agent.id);
  const completed = await seedRunState(app.store, original.id, "completed");
  for (let i = 0; i < 26; i++) {
    const run = app.store.insert("run", completed);
    app.store.db
      .prepare(
        "UPDATE records SET data=json_set(data,'$.createdAt',?) WHERE id=?",
      )
      .run(new Date(Date.now() - (i + 1) * 60000).toISOString(), run.id);
  }
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme,
        reducedMotion: "reduce",
      });
      const calls: Record<string, unknown>[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/history/search")
          calls.push(request.postDataJSON());
      });
      await page.goto(`${app.origin}/#agent/${agent.id}`);
      const result = page.getByRole("region", { name: "Open bugs" });
      await result.getByRole("link", { name: "View result" }).waitFor();
      await page.waitForLoadState("networkidle");
      receipts.push({
        case: "shared first page",
        width,
        colorScheme,
        requests: calls.filter(
          (c) => c.kind === "run" && c.agentId === agent.id,
        ).length,
      });
      const latestHref = await result
        .getByRole("link", { name: "View result" })
        .getAttribute("href");
      await page
        .getByRole("button", { name: "Next runs", exact: true })
        .click();
      await page.getByText("Page 2", { exact: true }).waitFor();
      assert.equal(
        await result
          .getByRole("link", { name: "View result" })
          .getAttribute("href"),
        latestHref,
      );
      await page
        .getByRole("button", { name: "Previous runs", exact: true })
        .click();
      await page.getByText("Page 1", { exact: true }).waitFor();
      await page.waitForLoadState("networkidle");
      calls.length = 0;
      app.store.update("agent", agent.id, {
        task: `Revision ${width}-${colorScheme}`,
      });
      const refreshedHistory = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/history/search" &&
          response.request().postDataJSON().kind === "run",
      );
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await refreshedHistory;
      await page.waitForLoadState("networkidle");
      await result.getByRole("link", { name: "View result" }).waitFor();
      receipts.push({
        case: "changed revision",
        width,
        colorScheme,
        requests: calls.filter(
          (c) => c.kind === "run" && c.agentId === agent.id,
        ).length,
      });

      let fail = true;
      await page.route("**/api/history/search", (route) =>
        route.request().postDataJSON().kind === "run" && fail
          ? route.fulfill({
              status: 503,
              json: { error: "History interrupted." },
            })
          : route.continue(),
      );
      await page.reload();
      await result.getByText("History interrupted.", { exact: true }).waitFor();
      await page
        .getByRole("button", { name: "Retry history", exact: true })
        .waitFor();
      fail = false;
      await result
        .getByRole("button", { name: "Retry latest result", exact: true })
        .click();
      await result.getByRole("link", { name: "View result" }).waitFor();
      await page
        .getByRole("button", { name: "Retry history", exact: true })
        .click();
      await page.getByRole("region", { name: "Runs", exact: true }).waitFor();
      await page.goto(`${app.origin}/#agents`);
      await page.getByText("Checkout", { exact: true }).first().waitFor();
      await page.waitForLoadState("networkidle");
      calls.length = 0;
      await page
        .getByRole("searchbox", { name: "Search", exact: true })
        .pressSequentially("Checkout", { delay: 20 });
      await page.waitForTimeout(250);
      await page.waitForLoadState("networkidle");
      receipts.push({
        case: "typing",
        width,
        colorScheme,
        queries: calls.filter((c) => c.kind === "agent").map((c) => c.search),
      });
      await page.getByText("Checkout", { exact: true }).first().waitFor();
      const report = await checkPage(page, policy);
      await writeFile(
        `${output}/${width}-${colorScheme}.json`,
        JSON.stringify(report, null, 2),
      );
      assert.deepEqual(report.findings, []);
      await page.close();
    }
  // A workspace change during a retry needs one more read after it settles.
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  await page.clock.install();
  await page.goto(`${app.origin}/#agents`);
  const rows = page.locator(".agent-list-row .name");
  await rows.filter({ hasText: "Checkout" }).first().waitFor();
  const gate = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const first = gate();
  const retry = gate();
  const captured = gate();
  let reads = 0;
  await page.route("**/api/history/search", async (route) => {
    const read = ++reads;
    if (read > 2) return route.continue();
    const response = await route.fetch();
    if (read === 2) captured.resolve();
    await (read === 1 ? first : retry).promise;
    await route.fulfill({ response });
  });
  try {
    await page.getByRole("button", { name: "Refresh agents" }).click();
    await page.clock.runFor(8500);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await captured.promise;
    app.store.update("agent", agent.id, { name: "Updated checkout" });
    app.store.update("project", project.id, { name: "Updated shop" });
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await page.locator(".sidebar-projects").getByText("Updated shop").waitFor();
    retry.resolve();
    await rows
      .filter({ hasText: "Updated checkout" })
      .waitFor({ timeout: 5000 });
    assert.equal(reads, 3);
  } finally {
    first.resolve();
    retry.resolve();
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
  }
  await writeFile(`${output}/receipt.json`, JSON.stringify(receipts, null, 2));
  for (const receipt of receipts)
    if (receipt.case === "typing")
      assert.deepEqual(receipt.queries, ["Checkout"]);
    else assert.equal(receipt.requests, 1);
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
