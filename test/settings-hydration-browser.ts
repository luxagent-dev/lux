// Delay the real Dashboard's hydration: Settings must not accept a click before
// its handlers exist, then must open with the first click at either breakpoint.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { checkPage, expectUI, uiPolicy } from "./ui-audit.mjs";

const directory = await mkdtemp(join(tmpdir(), "lux-settings-hydration-"));
const output = "test-results/settings-hydration";
await mkdir(output, { recursive: true });
const app = await createLux({ directory, port: 0, worker: false });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const results: unknown[] = [];
try {
  const initialState = {
    ...(await (await fetch(app.origin + "/api/state")).json()),
    hosted: true,
    operator: true,
  };
  const initialFeed = { items: [], total: 0, pageSize: 20 };
  const props = JSON.stringify({ initialState, initialFeed });
  const common = {
    bundle: true,
    write: false as const,
    define: { "process.env.NODE_ENV": '"production"' },
  };
  const component = JSON.stringify(resolve("web/app.tsx"));
  const server = await build({
    ...common,
    stdin: {
      contents: `import React from 'react';import{renderToString}from'react-dom/server';import{Dashboard}from ${component};export default renderToString(React.createElement(Dashboard,${props}));`,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    platform: "node",
    format: "cjs",
  });
  const serverPath = join(directory, "server.cjs");
  await writeFile(serverPath, server.outputFiles[0]!.text);
  const markup = (await import(serverPath)).default.default;
  assert.equal(typeof markup, "string");
  const client = await build({
    ...common,
    stdin: {
      contents: `import React from 'react';import{hydrateRoot}from'react-dom/client';import{Dashboard}from ${component};window.hydrationErrors=[];hydrateRoot(document.getElementById('root'),React.createElement(Dashboard,${props}),{onRecoverableError:e=>window.hydrationErrors.push(e.message)});`,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    platform: "browser",
    format: "esm",
  });
  const html = (await readFile("web/index.html", "utf8")).replace(
    '<div id="root"></div>',
    `<div id="root">${markup}</div>`,
  );
  for (const width of [390, 1440]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme,
        reducedMotion: "reduce",
      });
      let release!: () => void;
      const hydrate = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await context.route(app.origin + "/", (route) =>
          route.fulfill({ contentType: "text/html", body: html }),
        );
        await context.route("**/api/account/provider-keys", (route) =>
          route.fulfill({ json: { keys: [] } }),
        );
        await context.route("**/app.js", async (route) => {
          await hydrate;
          await route.fulfill({
            contentType: "text/javascript",
            body: client.outputFiles[0]!.text,
          });
        });
        await context.route(/\.css(?:\?|$)/, async (route) => {
          await hydrate;
          await route.continue();
        });
        const page = await context.newPage();
        page.setDefaultTimeout(15000);
        await page.goto(app.origin + "/", { waitUntil: "commit" });
        const settings =
          width === 390
            ? page
                .getByRole("navigation", { name: "Mobile navigation" })
                .getByRole("button", { name: "Settings", exact: true })
            : page.locator(
                'button[data-sidebar="menu-button"][aria-label="Settings"]',
              );
        await settings.waitFor();
        assert(
          await settings.isDisabled(),
          "Server Settings must wait for its event handlers.",
        );
        release();
        await settings.click();
        await page
          .getByRole(width === 390 ? "button" : "menuitem", {
            name: /^AI provider keys(?:\s|$)/,
          })
          .click();
        await page.getByLabel("Provider", { exact: true }).waitFor();
        await page.getByLabel("Saved key", { exact: true }).waitFor();
        await page.evaluate((mode) => {
          document.documentElement.dataset.mode = mode;
        }, colorScheme);
        const report = await checkPage(page, uiPolicy);
        await writeFile(
          `${output}/${width}-${colorScheme}.json`,
          JSON.stringify(report, null, 2),
        );
        await expectUI(
          page,
          {
            attach: async (_name: string, data: { body: string }) =>
              writeFile(
                `${output}/${width}-${colorScheme}-attachment.json`,
                data.body,
              ),
          },
          uiPolicy,
        );
        await page.screenshot({
          path: `${output}/${width}-${colorScheme}.png`,
          fullPage: true,
        });
        const errors = await page.evaluate(
          () => (window as any).hydrationErrors,
        );
        assert.deepEqual(errors, []);
        results.push({
          width,
          colorScheme,
          serverDisabled: true,
          firstClickOpenedProviderKeys: true,
          hydrationErrors: errors,
        });
      } finally {
        release();
        await context.close();
      }
    }
  }
} finally {
  await writeFile(`${output}/results.json`, JSON.stringify(results, null, 2));
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
