import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { PostgresStore } from "../src/postgres.ts";
import { projectSchema } from "../src/domain.ts";
import { performanceNext } from "./performance-next.ts";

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
  console.log(results);
} finally {
  await browser.close();
  await app.close();
}
