// Run against a local docs server with node --test test/docs-browser.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";

test("opening a low sidebar link keeps the clicked row in place", async () => {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    const ready = page.waitForResponse("**/search.json");
    await page.goto(
      `${process.env.DOCS_URL ?? "http://127.0.0.1:3400"}/quickstart`,
    );
    await ready;
    await page.evaluate(() => document.fonts.ready);
    const list = page.getByRole("navigation", { name: "Documentation" });
    const link = list.getByRole("link", { name: "Command line", exact: true });
    const pane = page.locator("#pane");
    await pane.evaluate((box) => (box.scrollTop = 400));
    await link.evaluate((row) => {
      const nav = row.closest("nav")!;
      nav.scrollTop +=
        row.getBoundingClientRect().bottom -
        nav.getBoundingClientRect().bottom +
        8;
    });
    const position = () =>
      link.evaluate((row) => ({
        sidebar: row.closest("nav")!.scrollTop,
        row: row.getBoundingClientRect().top,
        document: window.scrollY,
        article: document.getElementById("pane")!.scrollTop,
      }));
    const before = await position();
    assert.ok(before.sidebar > 0 && before.article > 0);
    const box = (await link.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForURL("**/command-line");
    await list
      .locator('a[href="/command-line"][aria-current="page"]')
      .waitFor();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    assert.deepEqual(await position(), { ...before, article: 0, document: 0 });
    await page.goBack();
    await page.waitForURL("**/quickstart");
    await page.waitForFunction(
      (top) => document.getElementById("pane")?.scrollTop === top,
      before.article,
    );
    await page.goForward();
    await page.waitForURL("**/command-line");
    await page
      .getByRole("heading", { name: "Command line", exact: true })
      .waitFor();
    assert.equal(await pane.evaluate((box) => box.scrollTop), 0);
  } finally {
    await browser.close();
  }
});
