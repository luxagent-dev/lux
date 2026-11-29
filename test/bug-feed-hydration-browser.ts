// Server UTC and browser local time can put the same reports in different date
// groups. Hydration must match the server before switching to the reader's zone.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import type { BugFeedResult } from "../web/bug-feed.tsx";
const date = new Date().toISOString().slice(0, 10);
const feed: BugFeedResult = {
  items: ["00:01:00", "23:59:00"].map((time, index) => ({
    id: String(index),
    title: `Bug ${index + 1}`,
    impact: "A saved value disappears.",
    suggestedFix: "Persist the value.",
    surface: "https://example.test/settings",
    createdAt: `${date}T${time}Z`,
    evidenceIds: [],
  })),
  total: 2,
  pageSize: 20,
};
const directory = await mkdtemp(join(tmpdir(), "lux-feed-hydration-"));
await build({
  stdin: {
    contents: `import React from 'react';import{renderToString}from'react-dom/server';import{BugFeed,initialFixFeedView}from ${JSON.stringify(resolve("web/bug-feed.tsx"))};export function render(feed){return renderToString(React.createElement(BugFeed,{request:async()=>feed,view:initialFixFeedView,setView:()=>{},initialFeed:feed}))}`,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: join(directory, "server.cjs"),
});
const renderer = await import(join(directory, "server.cjs"));
const markup = renderer.default.render(feed);

await build({
  stdin: {
    contents: `import React from 'react';import{hydrateRoot}from'react-dom/client';import{BugFeed,initialFixFeedView}from ${JSON.stringify(resolve("web/bug-feed.tsx"))};const feed=${JSON.stringify(feed)};window.hydrationErrors=[];hydrateRoot(document.getElementById('root'),React.createElement(BugFeed,{request:async()=>feed,view:initialFixFeedView,setView:()=>{},initialFeed:feed}),{onRecoverableError:e=>window.hydrationErrors.push(e.message)});`,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  platform: "browser",
  format: "esm",
  outfile: join(directory, "client.js"),
  define: { "process.env.NODE_ENV": '"production"' },
});
const server = createServer(async (req, res) => {
  if (req.url === "/client.js") {
    res.setHeader("Content-Type", "text/javascript");
    res.end(await readFile(join(directory, "client.js")));
    return;
  }
  res.setHeader("Content-Type", "text/html");
  res.end(
    `<!doctype html><html><head><meta charset="UTF-8"></head><body><div id="root">${markup}</div><script type="module" src="/client.js"></script></body></html>`,
  );
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ timezoneId: "Etc/GMT+12" });
  await page.goto(
    `http://127.0.0.1:${(server.address() as { port: number }).port}`,
  );
  await page.waitForFunction(
    () => document.querySelectorAll(".bug-feed-day").length === 2,
  );
  assert.deepEqual(
    await page.evaluate(() => (window as any).hydrationErrors),
    [],
  );
  await writeFile(
    "test-results/feed-hydration.json",
    JSON.stringify(
      {
        passed: true,
        serverZone: "UTC",
        browserZone: "Etc/GMT+12",
        reports: 2,
        localDateGroups: 2,
        hydrationErrors: 0,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await new Promise<void>((r) => server.close(() => r()));
  await rm(directory, { recursive: true, force: true });
}
