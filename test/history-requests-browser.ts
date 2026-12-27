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
      // Checkout is already visible before the search starts.
      await page.evaluate(() => {
        const timer = window.setTimeout.bind(window);
        window.setTimeout = new Proxy(timer, {
          apply(target, self, args) {
            if (args[1] === 150) args[1] = 1800;
            return Reflect.apply(target, self, args);
          },
        });
      });

      const searched = page.waitForResponse((response) => {
        if (new URL(response.url()).pathname !== "/api/history/search")
          return false;
        const query = response.request().postDataJSON();
        return query.kind === "agent" && query.search === "Checkout";
      });
      await page
        .getByRole("searchbox", { name: "Search", exact: true })
        .pressSequentially("Checkout", { delay: 20 });
      await searched;
      console.log("ORDER search at sample", JSON.stringify(calls));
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
  // A later change recovers the visible page after a failed background read.
  {
    const runs = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    await runs.goto(`${app.origin}/#runs`);
    const firstPage = runs.getByText("Page 1", { exact: true });
    await firstPage.waitFor();
    const refresh = () =>
      runs.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
    await runs.route(
      "**/api/history/search",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "Page unavailable." },
        }),
      { times: 1 },
    );
    app.store.update("project", project.id, { name: "Updated shop" });
    await refresh();
    const error = runs.getByText("Page unavailable.", { exact: true });
    await error.waitFor({ timeout: 5000 });
    assert(await firstPage.isVisible());
    const newest = app.store.insert("run", completed);
    const recovered = runs.waitForResponse("**/api/history/search", {
      timeout: 5000,
    });
    await refresh();
    assert((await recovered).ok());
    await runs
      .locator(`.run-row[href*="${newest.id}"]`)
      .waitFor({ timeout: 5000 });
    assert(await firstPage.isVisible());
    assert.equal(await error.count(), 0);
    await runs.close();
  }
  // A failed Next read keeps its error and cursor, even if the workspace
  // changed while the request or its replacement was pending.
  for (const replace of [false, true]) {
    const runs = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    await runs.clock.install();
    await runs.goto(`${app.origin}/#runs`);
    const next = runs.getByRole("button", { name: "Next runs", exact: true });
    await next.waitFor();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cursors: string[] = [];
    let fail = true;
    await runs.route("**/api/history/search", async (route) => {
      cursors.push(route.request().postDataJSON().cursor);
      if (!fail) return route.continue();
      await held;
      await route.fulfill({
        status: 503,
        json: { error: "Page unavailable." },
      });
    });
    try {
      const read = () =>
        runs.waitForRequest("**/api/history/search", { timeout: 5000 });
      await Promise.all([read(), next.click()]);
      if (replace) {
        await runs.clock.runFor(8500);
        await Promise.all([
          read(),
          runs.getByRole("button", { name: "Try again", exact: true }).click(),
        ]);
      }
      const name = replace ? "Newer shop" : "New shop";
      app.store.update("project", project.id, { name });
      await runs.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await runs
        .locator(".sidebar-projects")
        .getByText(name, { exact: true })
        .waitFor();
      const failed = runs.waitForResponse("**/api/history/search", {
        timeout: 5000,
      });
      release();
      assert.equal((await failed).status(), 503);
      const retryPage = runs.getByRole("button", { name: "Retry history" });
      await retryPage.waitFor({ timeout: 5000 });
      await runs.clock.runFor(32);
      assert.equal(cursors.length, replace ? 2 : 1);
      fail = false;
      await retryPage.click();
      await runs.getByText("Page 2", { exact: true }).waitFor();
      // Count through the successful render, including any read that started
      // after the error first appeared but before the retry finished.
      await runs.clock.runFor(32);
      assert.equal(cursors.length, replace ? 3 : 2);
      assert(cursors[0] && cursors.every((cursor) => cursor === cursors[0]));
    } finally {
      release();
      await runs.unrouteAll({ behavior: "wait" });
      await runs.close();
    }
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
