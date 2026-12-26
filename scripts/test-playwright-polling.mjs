import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Test preload only; the installed package, which production workers also use,
// stays unchanged. Playwright looks for an element at 0, 20, 70, 170 and 270 ms,
// then every 500 ms. Most pages are ready soon after 270 ms, so tests spent a
// fifth of their time waiting for the next look. Timeouts keep their length.
const backoff = "[20, 50, 100, 100, 500]";
registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.endsWith("/playwright-core/lib/coreBundle.js")) return result;
    const source = String(result.source);
    assert.equal(
      source.split(backoff).length,
      2,
      "Playwright changed its retry schedule. Update this preload.",
    );
    return { ...result, source: source.replace(backoff, "[20, 50, 100]") };
  },
});

// Slow only the page renderer, leaving the test runner and server at full speed.
const { chromium } = await import("playwright");
const launch = chromium.launch.bind(chromium);
chromium.launch = async (...args) => {
  const browser = await launch(...args);
  const seen = new WeakSet();
  const slow = async (page) => {
    if (!seen.has(page)) {
      seen.add(page);
      const session = await page.context().newCDPSession(page);
      await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      console.log("Page CPU slowed 4x");
    }
    return page;
  };
  const makePage = browser.newPage.bind(browser);
  browser.newPage = async (...opts) => slow(await makePage(...opts));
  const makeContext = browser.newContext.bind(browser);
  browser.newContext = async (...opts) => {
    const context = await makeContext(...opts);
    const next = context.newPage.bind(context);
    context.newPage = async (...params) => slow(await next(...params));
    return context;
  };
  return browser;
};
