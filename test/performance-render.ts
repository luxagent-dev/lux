import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { PostgresStore } from "../src/postgres.ts";
import { projectSchema } from "../src/domain.ts";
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
    await context.route("**/_next/static/**/*.js", (route) => route.abort());
    await context.route("https://clerk.lux.test/**", (route) => route.abort());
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
    const html = await response!.text();
    await page
      .getByRole("heading", { name: "No agents", exact: true })
      .waitFor();
    assert(html.includes("Current account project"));
    assert(!html.includes("Other account private project"));
    assert(/private|no-store/.test(response!.headers()["cache-control"] || ""));
    await page.screenshot({
      path: `artifacts/performance/server-render-${width}.png`,
    });
    results.push({
      width,
      appJavaScriptBlocked: true,
      workspaceVisible: true,
      accountIsolation: true,
      privateResponse: true,
    });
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
          await context.route("https://clerk.lux.test/**", (route) =>
            route.abort(),
          );
          const page = await context.newPage();
          const errors: string[] = [];
          page.on("pageerror", (error) => errors.push(error.message));
          await page.goto(app.origin + path);
          await page
            .getByRole("button", { name: "Run example", exact: true })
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
            .getByRole("button", { name: "Run example", exact: true })
            .click();
          await page
            .getByRole("heading", {
              name: "Webhook guide links to a missing page",
            })
            .waitFor();
          await audit("example");
          assert.deepEqual(errors, []);
        } finally {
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
