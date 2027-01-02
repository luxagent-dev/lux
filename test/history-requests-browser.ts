import { releaseCases } from "../scripts/test-cases.mjs";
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
  for (const [width, colorScheme] of releaseCases([390, 1440], [
    "light",
    "dark",
  ] as const)) {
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
      requests: calls.filter((c) => c.kind === "run" && c.agentId === agent.id)
        .length,
    });
    const latestHref = await result
      .getByRole("link", { name: "View result" })
      .getAttribute("href");
    await page.getByRole("button", { name: "Next runs", exact: true }).click();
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
      requests: calls.filter((c) => c.kind === "run" && c.agentId === agent.id)
        .length,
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
  // The Agents and Runs lists and the newest runs are read once someone uses
  // the page, so a first visit to any of them shows without waiting. An untouched or hidden tab
  // reads nothing, and visiting does not read a list again.
  {
    const early = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      reducedMotion: "reduce",
    });
    const kinds: string[] = [];
    const runReads: string[] = [];
    early.on("request", (request) => {
      const { pathname, search } = new URL(request.url());
      if (pathname === "/api/history/search") {
        const query = request.postDataJSON();
        kinds.push(query.agentId ? "agent's runs" : query.kind);
      }
      // A run itself, not the results an agent's page shows.
      if (!search && /^\/api\/runs\/[\w-]+$/.test(pathname))
        runReads.push(pathname);
    });
    await early.goto(`${app.origin}/#usage`);
    await early.locator("main h1").first().waitFor();
    await early.waitForLoadState("networkidle");
    await early.waitForTimeout(500);
    const untouched = kinds.length;
    const visibility = (state: string) =>
      early.evaluate((value) => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => value,
        });
      }, state);
    await visibility("hidden");
    await early.mouse.move(700, 450);
    await early.waitForTimeout(500);
    const hidden = kinds.length;
    await visibility("visible");
    const lists = Promise.all(
      ["agent", "run"].map((kind) =>
        early.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/api/history/search" &&
            response.request().postDataJSON().kind === kind,
          { timeout: 5000 },
        ),
      ),
    );
    await early.mouse.move(710, 460);
    await lists;
    await early.waitForLoadState("networkidle");
    // The newest runs are read after the lists, each once.
    for (let waited = 0; runReads.length < 5 && waited < 5000; waited += 50)
      await early.waitForTimeout(50);
    await early.waitForLoadState("networkidle");
    await early.waitForTimeout(300);
    const earlyRuns = runReads.length;
    // From here the server does not answer a list or a run until each has
    // shown.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    for (const address of [
      "**/api/history/search",
      "**/api/runs/*",
      "**/api/projects/**",
    ])
      await early.route(address, async (route) => {
        await held;
        await route.continue().catch(() => undefined);
      });
    const shows = (text: string) =>
      early
        .locator("main")
        .getByText(text, { exact: true })
        .first()
        .waitFor({ timeout: 3000 })
        .then(
          () => true,
          () => false,
        );
    const side = early.getByRole("complementary");
    await side.getByRole("link", { name: "Agents", exact: true }).click();
    const agents = await shows("Checkout");
    await side.getByRole("link", { name: "Runs", exact: true }).click();
    const runs = await shows("Page 1");
    // Neither visit asked for its list again.
    const reads = [...kinds].sort();
    // The first agent's latest result and setting were read ahead too.
    await side.getByRole("link", { name: "Agents", exact: true }).click();
    await early.locator(`main a[href="#agent/${agent.id}"]`).first().click();
    const agentPage =
      (await early
        .getByRole("region", { name: "Open bugs" })
        .getByRole("link", { name: "View result" })
        .waitFor({ timeout: 3000 })
        .then(
          () => true,
          () => false,
        )) &&
      (await early.locator(".verification-settings [role=status]").count()) ===
        0;
    await early.goBack();
    await side.getByRole("link", { name: "Runs", exact: true }).click();
    await shows("Page 1");
    await early.locator("main .run-row .run-agent").first().click();
    const run = await early
      .locator(".run-layout")
      .waitFor({ timeout: 3000 })
      .then(
        () => true,
        () => false,
      );
    release();
    await early.waitForLoadState("networkidle");
    const receipt = {
      case: "early lists",
      untouched,
      hidden,
      agents,
      runs,
      agentPage,
      run,
      earlyRuns,
      distinctRuns: new Set(runReads.slice(0, earlyRuns)).size,
      reads,
    };
    receipts.push(receipt);
    assert.deepEqual(receipt, {
      case: "early lists",
      untouched: 0,
      hidden: 0,
      agents: true,
      runs: true,
      agentPage: true,
      run: true,
      earlyRuns: 5,
      distinctRuns: 5,
      reads: ["agent", "agent's runs", "run"],
    });
    await early.close();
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
      .locator(`.run-row .run-agent[href*="${newest.id}"]`)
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
      // The first click also lets the Agents list, and the first agents'
      // runs, be read ahead of a visit.
      if (
        route.request().postDataJSON().kind !== "run" ||
        route.request().postDataJSON().agentId
      )
        return route.continue();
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
        runs.waitForRequest(
          (request) =>
            new URL(request.url()).pathname === "/api/history/search" &&
            request.postDataJSON().kind === "run" &&
            !request.postDataJSON().agentId,
          { timeout: 5000 },
        );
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
      const failed = runs.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/history/search" &&
          response.request().postDataJSON().kind === "run" &&
          !response.request().postDataJSON().agentId,
        { timeout: 5000 },
      );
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
    else if (receipt.case !== "early lists") assert.equal(receipt.requests, 1);
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
