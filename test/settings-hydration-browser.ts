// Delay the real Dashboard's hydration: Settings, Search and "Run an agent" must
// not accept a click before their handlers exist, then must open with the first
// click at either breakpoint.
import { releaseCases } from "../scripts/test-cases.mjs";
import { openSetting } from "./settings-page.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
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
  // An existing workspace, so Settings opens over the Findings list rather
  // than the first investigation.
  const project = app.store.insert(
    "project",
    projectSchema.parse({
      name: "Fieldwork",
      origin: "https://fieldwork.example",
    }),
  );
  app.store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id, name: "Checkout" }),
  );
  const initialState = {
    ...(await (await fetch(app.origin + "/api/state")).json()),
    hosted: true,
    operator: true,
  };
  const props = JSON.stringify({ initialState });
  const common = {
    bundle: true,
    outfile: "app.js",
    write: false as const,
    define: { "process.env.NODE_ENV": '"production"' },
  };
  const component = JSON.stringify(resolve("web/app.tsx"));
  const server = await build({
    ...common,
    stdin: {
      // Like Next's streaming render, wait for lazy sections such as Findings.
      contents: `import React from 'react';import{prerenderToNodeStream}from'react-dom/static';import{Dashboard}from ${component};export default async()=>{const{prelude}=await prerenderToNodeStream(React.createElement(Dashboard,${props}));let html='';for await(const chunk of prelude)html+=chunk;return html};`,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    platform: "node",
    format: "cjs",
  });
  const serverPath = join(directory, "server.cjs");
  await writeFile(
    serverPath,
    server.outputFiles.find((f) => f.path.endsWith(".js"))!.text,
  );
  const markup = await (await import(serverPath)).default.default();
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
    /<div id="root">[\s\S]*<\/div>/,
    () => `<div id="root">${markup}</div>`,
  );
  for (const [width, colorScheme] of releaseCases([390, 1440], [
    "dark",
  ] as const)) {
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
          body: client.outputFiles.find((f) => f.path.endsWith(".js"))!.text,
        });
      });
      await context.route(/\.css(?:\?|$)/, async (route) => {
        await hydrate;
        if (new URL(route.request().url()).pathname === "/app.css")
          return route.fulfill({
            contentType: "text/css",
            body: client.outputFiles.find((f) => f.path.endsWith(".css"))!.text,
          });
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
          : page.locator(".lux-sidebar .workspace-switcher");
      await settings.waitFor();
      assert(
        await settings.isDisabled(),
        "Server Settings must wait for its event handlers.",
      );
      // The styles that hide the other header are held back too.
      const header = page.locator(
        width === 390 ? ".mobile-topbar" : ".lux-sidebar",
      );
      const button = (name: string) =>
        header.getByRole("button", { name, exact: true });
      for (const name of ["Search", "Run an agent"])
        assert(
          await button(name).isDisabled(),
          `Server ${name} must wait for its event handlers.`,
        );
      release();
      await button("Run an agent").click();
      await page.getByRole("menuitem", { name: "New investigation" }).waitFor();
      await page.keyboard.press("Escape");
      await openSetting(page, "AI provider keys");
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
      const errors = await page.evaluate(() => (window as any).hydrationErrors);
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
} finally {
  await writeFile(`${output}/results.json`, JSON.stringify(results, null, 2));
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
