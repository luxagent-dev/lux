// Server UTC and browser local time can put the same reports in different date
// groups. Hydration must match the server before switching to the reader's zone.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import { checkPage } from "./ui-audit.ts";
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
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
await mkdir("test-results", { recursive: true });
const directory = await mkdtemp(join(tmpdir(), "lux-feed-hydration-"));
await build({
  stdin: {
    contents: `import React from 'react';import{renderToString}from'react-dom/server';import{BugFeed,initialFixFeedView}from ${JSON.stringify(resolve("web/bug-feed.tsx"))};export function render(feed,seeded=true){return renderToString(React.createElement(BugFeed,{request:async()=>feed,view:initialFixFeedView,setView:()=>{},initialFeed:seeded?feed:undefined,revision:0}))}`,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: join(directory, "server.cjs"),
});
const renderer = await import(join(directory, "server.cjs"));
// Hydration must reuse a matching server page even when Strict Mode replays
// effects. Query/revision changes, errors/retries and unseeded mounts must read.
for (const mode of ["production", "development"]) {
  await build({
    stdin: {
      contents: `
        import React,{useState,StrictMode} from 'react';
        import{hydrateRoot}from'react-dom/client';
        import{BugFeed,initialFixFeedView}from ${JSON.stringify(resolve("web/bug-feed.tsx"))};
        const feed=${JSON.stringify(feed)};
        const seeded=!new URLSearchParams(location.search).has('unseeded');
        window.hydrationErrors=[];window.feedReads=[];
        const request=async(_path,_method,input)=>{
          window.feedReads.push(input);
          if(window.failNextFeed){window.failNextFeed=false;throw new Error('Feed interrupted.');}
          return feed;
        };
        function Test(){
          const[view,setView]=useState(initialFixFeedView);
          const[revision,setRevision]=useState(0);
          window.refreshFeed=()=>setRevision(v=>v+1);
          return <BugFeed request={request} view={view} setView={setView} revision={revision} initialFeed={seeded?feed:undefined}/>;
        }
        hydrateRoot(document.getElementById('root'),<StrictMode><Test/></StrictMode>,{onRecoverableError:e=>window.hydrationErrors.push(e.message)});
      `,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    platform: "browser",
    format: "esm",
    outfile: join(directory, `${mode}.js`),
    define: { "process.env.NODE_ENV": JSON.stringify(mode) },
  });
}
const server = createServer(async (req, res) => {
  if (req.url === "/production.js" || req.url === "/development.js") {
    res.setHeader("Content-Type", "text/javascript");
    res.end(await readFile(join(directory, req.url.slice(1))));
    return;
  }
  if (
    req.url === "/style.css" ||
    req.url === "/workspace.css" ||
    req.url === "/kumo.css"
  ) {
    res.setHeader("Content-Type", "text/css");
    res.end(
      await readFile(
        req.url === "/kumo.css" ? "dist/web/kumo.css" : `web${req.url}`,
      ),
    );
    return;
  }
  const query = new URL(req.url || "/", "http://localhost").searchParams;
  const markup = renderer.default.render(feed, !query.has("unseeded"));
  const mode = query.get("mode") || "production";
  res.setHeader("Content-Type", "text/html");
  res.end(
    `<!doctype html><html lang="en" data-mode="dark"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/kumo.css"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/workspace.css"></head><body><main class="app-main fix-feed-page"><div class="page-shell"><div id="root">${markup}</div></div></main><script type="module" src="/${mode}.js"></script></body></html>`,
  );
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const receipts: Record<string, unknown>[] = [];
try {
  for (const mode of ["production", "development"])
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        const page = await browser.newPage({
          timezoneId: "Etc/GMT+12",
          viewport: { width, height: 900 },
          colorScheme,
          reducedMotion: "reduce",
        });
        for (const seeded of [true, false]) {
          await page.goto(
            `http://127.0.0.1:${(server.address() as { port: number }).port}/?mode=${mode}${seeded ? "" : "&unseeded"}`,
          );
          await page.waitForFunction(
            () => document.querySelectorAll(".bug-feed-day").length === 2,
          );
          await page.waitForTimeout(250);
          const initialReads = await page.evaluate(
            () => (window as any).feedReads.length,
          );
          assert.deepEqual(
            await page.evaluate(() => (window as any).hydrationErrors),
            [],
          );
          const beforeQuery = initialReads;
          await page
            .getByRole("searchbox", { name: "Search fixes" })
            .fill("Bug");
          await page.waitForFunction(
            (count) => (window as any).feedReads.length > count,
            beforeQuery,
          );
          await page.waitForFunction(
            () => !!document.querySelector("[data-feed-ready]"),
          );
          await page.getByRole("searchbox", { name: "Search fixes" }).fill("");
          await page.waitForFunction(
            (count) => (window as any).feedReads.length > count + 1,
            beforeQuery,
          );
          await page.evaluate(() => (window as any).refreshFeed());
          await page.waitForFunction(
            (count) => (window as any).feedReads.length > count + 2,
            beforeQuery,
          );
          await page.evaluate(() => {
            (window as any).failNextFeed = true;
            (window as any).refreshFeed();
          });
          await page.getByText("Feed interrupted.", { exact: true }).waitFor();
          await page
            .getByRole("button", { name: "Retry", exact: true })
            .click();
          await page.waitForFunction(
            () => !!document.querySelector("[data-feed-ready]"),
          );
          const totalReads = await page.evaluate(
            () => (window as any).feedReads.length,
          );
          receipts.push({
            mode,
            width,
            colorScheme,
            seeded,
            initialReads,
            subsequentReads: totalReads - initialReads,
          });
          if (seeded && mode === "production") {
            const report = await checkPage(page, policy);
            await writeFile(
              `test-results/feed-hydration-${width}-${colorScheme}.json`,
              JSON.stringify(report, null, 2),
            );
            assert.deepEqual(report.findings, []);
          }
        }
        await page.close();
      }
  await writeFile(
    "test-results/feed-hydration.json",
    JSON.stringify(
      {
        passed: receipts.every(
          (receipt) =>
            receipt.initialReads === (receipt.seeded ? 0 : 1) &&
            receipt.subsequentReads === 5,
        ),
        serverZone: "UTC",
        browserZone: "Etc/GMT+12",
        reports: 2,
        localDateGroups: 2,
        hydrationErrors: 0,
        receipts,
      },
      null,
      2,
    ),
  );
  for (const receipt of receipts) {
    assert.equal(receipt.initialReads, receipt.seeded ? 0 : 1);
    assert.equal(receipt.subsequentReads, 5);
  }
} finally {
  await browser.close();
  await new Promise<void>((r) => server.close(() => r()));
  await rm(directory, { recursive: true, force: true });
}
