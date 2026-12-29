// Set DOCS_URL to reuse a running docs server locally.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import test, { type TestContext } from "node:test";
import { nextReady } from "./next-ready.ts";
import { launchSiteBrowser } from "./site-browser.ts";

async function docsServer(t: TestContext) {
  if (process.env.DOCS_URL) return process.env.DOCS_URL;
  // Browser jobs build the main app, but the docs have their own lockfile and build.
  const options = { cwd: "docs", stdio: "inherit" } as const;
  execFileSync("bun", ["install", "--frozen-lockfile"], options);
  execFileSync("bun", ["run", "build"], options);
  const server = spawn(
    process.execPath,
    ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "0"],
    { cwd: "docs", stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => {
    server.kill();
  });
  return nextReady(server, undefined, "/quickstart");
}

test("opening a low sidebar link keeps the clicked row in place", async (t) => {
  const origin = await docsServer(t);
  const browser = await launchSiteBrowser();
  try {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    const ready = page.waitForResponse("**/search.json");
    await page.goto(`${origin}/quickstart`);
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
