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

test("sidebar navigation and reading position", async (t) => {
  const origin = await docsServer(t);
  const browser = await launchSiteBrowser();
  try {
    await t.test(
      "hover prepares the page Markdown for one-click copy",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 1440, height: 900 },
          permissions: ["clipboard-read", "clipboard-write"],
        });
        const requests: string[] = [];
        page.on("request", (request) => {
          if (request.url().endsWith(".md")) requests.push(request.url());
        });
        const ready = page.waitForResponse("**/search.json");
        await page.goto(`${origin}/quickstart`);
        await ready;
        const button = page.getByRole("button", { name: "Copy as Markdown" });
        const url = `${origin}/quickstart.md`;
        assert.deepEqual(requests, []);
        const response = page.waitForResponse(url);
        await button.hover();
        const expected = await (await response).text();
        assert.match(expected, /^# Find your first bug/);
        await button.click();
        await page.locator('[data-copy-state="copied"]').waitFor();
        assert.equal(
          await page.evaluate(() => navigator.clipboard.readText()),
          expected,
        );
        assert.deepEqual(requests, [url]);
        await page.close();
      },
    );

    for (const entry of ["search", "bookmark", "article"]) {
      await t.test(
        `the selected row clears both fades from ${entry}`,
        async () => {
          const page = await browser.newPage({
            viewport: { width: 1440, height: entry === "search" ? 900 : 700 },
          });
          const ready = page.waitForResponse("**/search.json");
          const path =
            entry === "search"
              ? "/"
              : entry === "article"
                ? "/quickstart"
                : "/github";
          await page.goto(origin + path);
          await ready;
          if (entry === "search") {
            await page
              .getByRole("button", { name: "Search the docs" })
              .first()
              .click();
            await page.getByRole("combobox").fill("command line");
            await page
              .getByRole("option", { selected: true })
              .filter({ hasText: /command line/i })
              .waitFor();
            await page.keyboard.press("Enter");
          } else if (entry === "article") {
            await page
              .locator('main a[href="/github#connect"]')
              .first()
              .click();
          }
          const href = entry === "search" ? "/command-line" : "/github";
          const row = page
            .getByRole("navigation", { name: "Documentation" })
            .locator(`a[href="${href}"][aria-current="page"]`);
          const gaps = await row.evaluate(async (link) => {
            await document.fonts.ready;
            await new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            );
            const view = link.closest("nav")!.getBoundingClientRect();
            const at = link.getBoundingClientRect();
            return { top: at.top - view.top, bottom: view.bottom - at.bottom };
          });
          await page.close();
          assert.ok(gaps.top >= 12 && gaps.bottom >= 28, JSON.stringify(gaps));
        },
      );
    }
    await t.test(
      "opening a low sidebar link keeps the clicked row in place",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 1440, height: 900 },
        });
        const ready = page.waitForResponse("**/search.json");
        await page.goto(`${origin}/quickstart`);
        await ready;
        await page.evaluate(() => document.fonts.ready);
        const list = page.getByRole("navigation", { name: "Documentation" });
        const link = list.getByRole("link", {
          name: "Command line",
          exact: true,
        });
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
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        );
        assert.deepEqual(await position(), {
          ...before,
          article: 0,
          document: 0,
        });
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
      },
    );
  } finally {
    await browser.close();
  }
});
