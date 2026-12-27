import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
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
  const failures: number[] = [];
  await mkdir("artifacts/performance", { recursive: true });
  const probe = async (n: number) => {
    const width = 390;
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

    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", {
      rate: [1, 3, 5, 8][Math.floor(n / 40) % 4]!,
    });
    await page.addInitScript(() => {
      type State = Window & {
        trace?: unknown[];
        sample?: (event: string) => void;
      };
      const trace: unknown[] = ((window as State).trace = []);
      const ids = new WeakMap<Element, number>();
      let seq = 0,
        last = "";
      const sample = ((window as State).sample = (event: string) => {
        const mains = [...document.querySelectorAll("main")].map((el) => {
          if (!ids.has(el)) ids.set(el, ++seq);
          const { x, y, width, height } = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return {
            id: ids.get(el),
            x,
            y,
            width,
            height,
            hidden: el.closest("[hidden]")?.id,
            display: style.display,
            visibility: style.visibility,
          };
        });
        const root = document.documentElement;
        const value = {
          mains,
          innerWidth,
          clientWidth: root?.clientWidth,
          scrollWidth: root?.scrollWidth,
          scrollX,
          scrollY,
          css: [
            ...document.querySelectorAll<HTMLLinkElement>(
              'link[rel="stylesheet"]',
            ),
          ].map((l) => !!l.sheet),
          ready: document.readyState,
        };
        const key = JSON.stringify(value);
        if (event !== "frame" || last !== key)
          trace.push({ event, ms: performance.now(), ...value });
        last = key;
      });
      const frame = () => {
        sample("frame");
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      new MutationObserver((records) => {
        for (const record of records)
          for (const el of record.removedNodes) {
            if (
              el instanceof Element &&
              (el.matches("main") || el.querySelector("main"))
            )
              sample(
                "removed-" +
                  ids.get(el.matches("main") ? el : el.querySelector("main")!),
              );
          }
      }).observe(document, { subtree: true, childList: true });
    });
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
      const visible = page.locator("main:visible");
      const handle = n % 2 ? await visible.elementHandle() : null;
      const main = handle
        ? await handle.boundingBox()
        : await visible.boundingBox();

      if (main?.x !== 0 || main.width < width - 1 || n < 2) {
        const [picture, selected, trace] = await Promise.all([
          page.screenshot(),
          handle?.evaluate((el) => ({
            connected: el.isConnected,
            hidden: el.closest("[hidden]")?.id,
            rect: el.getBoundingClientRect().toJSON(),
          })),
          page.evaluate(() => {
            const w = window as Window & {
              trace?: unknown[];
              sample?: (event: string) => void;
            };
            w.sample?.("afterBox");
            return w.trace;
          }),
        ]);
        console.log("PROOF", n, JSON.stringify({ main, selected, trace }));
        const data = picture.toString("base64").match(/.{1,3000}/g)!;
        data.forEach((chunk, i) =>
          console.log("PICTURE", n, i, data.length, chunk),
        );
        if (main?.x !== 0 || main.width < width - 1) failures.push(n);
      }
    }
    assert(html.includes("Current account project"));
    await context.close();
  };
  for (let i = 0; i < 320; i += 4)
    await Promise.all([0, 1, 2, 3].map((offset) => probe(i + offset)));
  console.log("TOTAL", JSON.stringify(failures));
  assert.deepEqual(failures, []);
} finally {
  await browser.close();
  await app.close();
}
