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

  await mkdir("artifacts/performance", { recursive: true });
  const probe = async (n: number) => {
    const width = 390;
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      javaScriptEnabled: n < 320,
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
    // Streaming can replace the loading frame between finding a visible
    // element and reading its box. Measure the whole layout in one turn.
    const layout = await page.evaluate(() => {
      const boxes = (selector: string) =>
        [...document.querySelectorAll(selector)].flatMap((element) => {
          const { x, width, height } = element.getBoundingClientRect();
          return width > 0 &&
            height > 0 &&
            getComputedStyle(element).visibility === "visible"
            ? [{ x, width }]
            : [];
        });
      return {
        loadingFixes: document.body.innerText.includes("Loading fixes"),
        sidebars: boxes(".lux-sidebar"),
        mains: boxes("main"),
        viewport: innerWidth,
        pageWidth: document.documentElement.scrollWidth,
        scrollX,
        scrollY,
      };
    });
    const details = JSON.stringify(layout);
    assert(!layout.loadingFixes, details);
    assert.equal(layout.sidebars.length, width > 900 ? 1 : 0, details);
    if (width <= 900) {
      assert.equal(layout.mains.length, 1, details);
      const [main] = layout.mains;
      assert(main?.x === 0 && main.width >= width - 1, details);
    }
    if (n >= 320) {
      const shot = await page.screenshot();
      if (n === 320) {
        const data = shot.toString("base64").match(/.{1,3000}/g)!;
        data.forEach((chunk, i) =>
          console.log("PICTURE", n, i, data.length, chunk),
        );
      }
      console.log("ATOMIC", n, details);
    }
    assert(html.includes("Current account project"));
    await context.close();
  };
  for (let i = 0; i < 320; i += 4)
    await Promise.all([0, 1, 2, 3].map((offset) => probe(i + offset)));
  console.log("ATOMIC 320");
  for (let n = 320; n < 324; n++) await probe(n);
  console.log("ATOMIC no scripts 4");
} finally {
  await browser.close();
  await app.close();
}
