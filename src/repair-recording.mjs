import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { writeFile } from "node:fs/promises";
import { actionMarkersInit } from "./recording-markers.mjs";
const require = createRequire(join(process.cwd(), "package.json"));
let playwrightPackage;
try {
  playwrightPackage = require.resolve("playwright/package.json");
} catch {
  playwrightPackage = createRequire(import.meta.url).resolve(
    "playwright/package.json",
  );
}
const { chromium } = await import(
  pathToFileURL(join(dirname(playwrightPackage), "index.mjs")).href
);
const launch = chromium.launch.bind(chromium),
  captured = new WeakSet();
let count = 0;
let recording = 0;
chromium.launch = async (options) => {
  const browser = await launch(options),
    newContext = browser.newContext.bind(browser);
  const capture = async (page) => {
    if (captured.has(page) || page.isClosed()) return;
    captured.add(page);
    await page.waitForTimeout(2000);
    await page.screenshot({
      path: join(
        process.env.LUX_REPAIR_MEDIA,
        `${process.env.LUX_REPAIR_PHASE}.png`,
      ),
    });
    const events = await page.evaluate(
      () => window.__reviewActions?.events || [],
    );
    await writeFile(
      join(process.env.LUX_REPAIR_MEDIA, `actions-${++count}.json`),
      JSON.stringify(events, null, 2),
    );
  };
  browser.newContext = async (settings = {}) => {
    const viewport = settings.viewport ||
      settings.recordVideo?.size || { width: 1280, height: 900 };
    const context = await newContext({
      ...settings,
      viewport,
      recordVideo: { dir: process.env.LUX_REPAIR_MEDIA, size: viewport },
    });
    await context.addInitScript({
      content: `addEventListener('DOMContentLoaded',(${actionMarkersInit.toString()}),{once:true});`,
    });
    const videos = [];
    let closing;
    context.on("page", (page) => {
      const video = page.video();
      if (video) videos.push({ video, index: ++recording });
      const close = page.close.bind(page);
      page.close = async (options) => {
        await capture(page);
        return close(options);
      };
    });
    const close = context.close.bind(context);
    context.close = (options) =>
      (closing ||= (async () => {
        for (const page of context.pages()) await capture(page);
        await close(options);
        for (const { video, index } of videos)
          await video.saveAs(
            join(process.env.LUX_REPAIR_MEDIA, `capture-${index}.webm`),
          );
      })());
    return context;
  };
  const close = browser.close.bind(browser);
  browser.close = async (options) => {
    for (const context of browser.contexts()) await context.close();
    return close(options);
  };
  return browser;
};
