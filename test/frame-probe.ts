import assert from "node:assert/strict";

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

  for (const width of [390, 1440, 900, 901]) {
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

    const observations: string[] = [];
    page.on("console", (msg) => {
      if (msg.text().startsWith("FRAME ")) observations.push(msg.text());
    });
    await page.addInitScript(() => {
      let previous = "";
      const record = () => {
        const describe = (selector: string) =>
          Array.from(document.querySelectorAll(selector), (el) => {
            const r = el.getBoundingClientRect();
            return {
              hidden: el.closest("[hidden]")?.id ?? null,
              starting: !!el.closest(".starting"),
              width: r.width,
              height: r.height,
              visible: !!(
                r.width &&
                r.height &&
                getComputedStyle(el).visibility === "visible"
              ),
            };
          });
        const state = JSON.stringify({
          aside: describe(".lux-sidebar"),
          main: describe("main"),
          ready: !!document.querySelector("[data-inbox-ready]"),
        });
        if (state !== previous) console.log("FRAME " + state);
        previous = state;
      };
      new MutationObserver(record).observe(document, {
        attributes: true,
        childList: true,
        subtree: true,
      });
      const paint = () => {
        record();
        requestAnimationFrame(paint);
      };
      requestAnimationFrame(paint);
    });
    await page.goto(app.origin);
    await page
      .getByRole("heading", { name: "Findings", exact: true })
      .waitFor();
    console.log(
      "STATIC",
      width,
      await page.locator(".lux-sidebar").count(),
      await page.locator(".lux-sidebar:visible").count(),
      await page.locator("main:visible").count(),
    );
    await context.unroute(scripts);
    await page.reload();
    await page
      .getByRole("button", { name: "Start testing", exact: true })
      .waitFor();
    console.log(
      "LIVE",
      width,
      await page.locator(".lux-sidebar").count(),
      await page.locator(".lux-sidebar:visible").count(),
      await page.locator("main:visible").count(),
    );
    for (const row of new Set(observations)) console.log("TRACE", width, row);
    for (const row of observations)
      assert(
        JSON.parse(row.slice(6)).aside.filter(
          (el: { visible: boolean }) => el.visible,
        ).length <= 1,
      );
    await context.close();
  }
} finally {
  await browser.close();
  await app.close();
}
