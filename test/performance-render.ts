import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { performanceNext } from "./performance-next.ts";
import { checkPage, expectUI, uiPolicy } from "./ui-audit.mjs";

const app = await performanceNext(".");
const browser = await chromium
  .launch(process.platform === "darwin" ? { channel: "chrome" } : {})
  .catch(async (cause) => {
    await app.close();
    throw cause;
  });
try {
  for (const [owner, name] of [
    ["clerk:user_performance", "Current account project"],
    ["clerk:user_other", "Other account private project"],
  ] as const) {
    const store = new PostgresStore(owner, app.pool);
    await store.insert(
      "project",
      projectSchema.parse({ name, origin: "https://example.test" }),
    );
  }
  const results = [];
  await mkdir("artifacts/performance", { recursive: true });
  for (const width of [390, 1440]) {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
    });
    const scripts = "**/_next/static/**/*.js*";
    await context.route(scripts, (route) => route.abort());
    await context.route(`${app.clerkIssuer}/**`, (route) => route.abort());
    await context.addCookies([
      {
        name: "__session",
        value: app.token,
        url: app.origin,
        httpOnly: true,
        sameSite: "Lax",
      },
      { name: "__client_uat", value: String(app.issuedAt), url: app.origin },
    ]);
    const page = await context.newPage();
    const response = await page.goto(app.origin);
    assert.equal(response?.status(), 200);
    const html = await response.text();
    const frame = async () => {
      await page
        .getByRole("heading", { name: "Findings", exact: true })
        .waitFor();
      await page
        .locator(".finding-list.pending .finding-list-row")
        .first()
        .waitFor();
      assert.equal(await page.locator("[data-inbox-ready]").count(), 0);
    };
    await frame();
    assert(!(await page.locator("body").innerText()).includes("Loading fixes"));
    // The streamed workspace can still be hidden beside the loading frame.
    // Count visible sidebars so a duplicate on screen still fails.
    assert.equal(
      await page.locator(".lux-sidebar:visible").count(),
      width > 900 ? 1 : 0,
    );
    if (width <= 900) {
      const main = await page.locator("main:visible").boundingBox();
      assert(main?.x === 0 && main.width >= width - 1);
    }
    assert(html.includes("Current account project"));
    assert(!html.includes("Other account private project"));
    assert(/private|no-store/.test(response.headers()["cache-control"] || ""));
    await page.screenshot({
      path: `artifacts/performance/server-render-${width}.png`,
    });
    // The queue is fetched by the browser. Check both sides of that handoff.
    await context.unroute(scripts);
    await page.reload();
    await page
      .getByRole("heading", {
        name: "Lux finds bugs on your app while you sleep",
        exact: true,
      })
      .waitFor();
    await page
      .getByRole("button", { name: "Start testing", exact: true })
      .waitFor();
    const store = new PostgresStore("clerk:user_performance", app.pool);
    const project = (await store.list("project"))[0]!;
    const agent = await store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id }),
    );
    const run = await store.insert("run", {
      agentId: agent.id,
      scheduled: false,
      source: "api",
      model: agent.model,
      snapshot: { agent, project },
      state: "completed",
      phase: "explore",
      verifierSessionIds: [],
      actions: 0,
      deadline: Date.now() + 60000,
      cleanPasses: 0,
      discoveryVersion: 0,
    });
    // The feed reads evidence references, not private evidence blobs.
    const evidence = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      runId: run.id,
      phase: "explore",
      kind: "agent_report",
      contextId: run.id,
    };
    await app.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'evidence',$2,$3)",
      ["clerk:user_performance", evidence.id, JSON.stringify(evidence)],
    );
    const finding = await store.insert("finding", {
      projectId: project.id,
      runId: run.id,
      title: "Apartment number disappears after saving",
      impact: "Customers cannot save a complete delivery address.",
      suggestedFix: "Persist the apartment field when saving an address.",
      severity: "medium",
      surface: "https://example.test/addresses",
      expected: "Apartment 4B remains after reload.",
      actual: "The apartment field is empty after reload.",
      steps: "Save apartment 4B and reload.",
      basis: "Observed twice.",
      evidenceIds: [evidence.id],
      status: "suspected",
      fingerprint: "apartment",
    });
    await context.route(scripts, (route) => route.abort());
    await page.reload();
    await frame();
    await context.unroute(scripts);
    await page.reload();
    const title = page.getByRole("link", { name: finding.title, exact: true });
    await title.waitFor();
    assert.equal(await page.locator(".finding-bar:visible").count(), 0);
    await title.click();

    await page
      .getByRole("heading", { name: finding.title, exact: true })
      .waitFor();
    // The heading is known before the report arrives.
    await page.locator("[data-finding-title]").waitFor();
    assert(await page.getByText(finding.impact!, { exact: true }).isVisible());
    assert(
      await page.getByText(finding.suggestedFix!, { exact: true }).isVisible(),
    );
    await page.screenshot({
      path: `artifacts/performance/server-findings-${width}.png`,
    });
    await app.pool.query(
      "DELETE FROM lux_records WHERE owner=$1 AND kind IN ('agent','run','evidence','finding')",
      ["clerk:user_performance"],
    );
    results.push({
      width,
      populatedFeedVisible: true,
      feedLoadedAfterScriptsEnabled: true,
      appJavaScriptBlocked: true,
      workspaceVisible: true,
      accountIsolation: true,
      privateResponse: true,
    });
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }
  await writeFile(
    "artifacts/performance/server-render.json",
    JSON.stringify(results, null, 2),
  );
  const publicResults = [];
  for (const width of [390, 1440]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const bytes: Record<string, number> = {};
      for (const path of ["/home", "/"]) {
        const context = await browser.newContext({
          viewport: { width, height: 900 },
          colorScheme,
        });
        try {
          await context.route(`${app.clerkIssuer}/**`, (route) =>
            route.abort(),
          );
          const page = await context.newPage();
          const errors: string[] = [];
          page.on("pageerror", (error) => errors.push(error.message));
          await page.goto(app.origin + path);
          await page
            .getByRole("link", { name: "See the test run", exact: true })
            .waitFor();
          await page.waitForLoadState("networkidle");
          bytes[path] = await page.evaluate(() =>
            performance
              .getEntriesByType("resource")
              .filter((entry) => new URL(entry.name).pathname.endsWith(".js"))
              .reduce(
                (sum, entry) =>
                  sum + (entry as PerformanceResourceTiming).decodedBodySize,
                0,
              ),
          );
          const audit = async (state: string) => {
            const name = `artifacts/performance/public-${width}-${colorScheme}-${path === "/" ? "root" : "home"}-${state}`;
            const report = await checkPage(page, uiPolicy);
            await writeFile(`${name}.json`, JSON.stringify(report, null, 2));
            await page.screenshot({ path: `${name}.png`, fullPage: true });
            await expectUI(
              page,
              {
                attach: async (_name: string, attachment: { body: string }) =>
                  writeFile(`${name}-attachment.json`, attachment.body),
              },
              uiPolicy,
            );
          };
          await audit("page");
          await page
            .getByRole("link", { name: "See the test run", exact: true })
            .click();
          await page
            .getByRole("region", { name: "Product" })
            .getByText("Open the same link as someone else", { exact: true })
            .waitFor();
          await audit("example");
          assert.deepEqual(errors, []);
        } finally {
          await context.unrouteAll({ behavior: "ignoreErrors" });
          await context.close();
        }
      }
      publicResults.push({ width, colorScheme, jsBytes: bytes });
      await writeFile(
        "artifacts/performance/public-entry.json",
        JSON.stringify(publicResults, null, 2),
      );
      assert(
        bytes["/"]! <= bytes["/home"]! + 32768,
        "The logged-out root page must not load the workspace JavaScript.",
      );
    }
  }
  console.log(results);
} finally {
  await browser.close();
  await app.close();
}
