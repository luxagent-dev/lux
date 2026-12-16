// Measures how long a first-time visitor waits for the homepage dashboard
// demo to look finished, on a throttled phone and a desktop.
//
//   node test/dashboard-load-benchmark.ts                 local production build
//   node test/dashboard-load-benchmark.ts --url https://luxagent.dev
//   node test/dashboard-load-benchmark.ts --save-baseline save the result to beat
//   node test/dashboard-load-benchmark.ts --app ../main --save-baseline
//                                           measure another checkout's build
//
// Each sample opens a fresh browser context, like an incognito tab, and
// records the screen. The score is the time from navigation to the first frame
// after which the dashboard no longer changes, so a placeholder that differs
// from the finished dashboard does not count. The finished dashboard is also
// compared with the baseline's, so a faster page cannot look different.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { relative } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import { chromium, type Browser } from "playwright";
import sharp from "sharp";
import { startProductionApp } from "../scripts/demo-snapshot.ts";
import { freePort } from "../scripts/local.ts";

type Scenario = {
  name: "phone" | "desktop";
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  mobile: boolean;
  cpu: number;
  latency: number;
  download: number;
  upload: number;
};

// The phone matches Lighthouse's mobile profile: slow 4G and a 4x slower CPU.
const SCENARIOS: Scenario[] = [
  {
    name: "phone",
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    mobile: true,
    cpu: 4,
    latency: 150,
    download: (1.6 * 1024 * 1024) / 8,
    upload: (750 * 1024) / 8,
  },
  {
    name: "desktop",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    mobile: false,
    cpu: 1,
    latency: 40,
    download: (10 * 1024 * 1024) / 8,
    upload: (5 * 1024 * 1024) / 8,
  },
];

// The demo's charts follow the visitor's date, so every sample sees the same
// one. Only the wall clock moves; timers run as usual.
const VISIT = {
  at: "2026-12-14T15:00:00Z",
  timezoneId: "UTC",
  locale: "en-US",
};

// Frames are compared small and in grey, so compression noise and subpixel
// text do not count as change.
const COMPARE_SIZE = 240;
const PIXEL_TOLERANCE = 24;
const CHANGED_FRACTION = 0.0005;
const LOOK_TOLERANCE = 0.01;

const args = process.argv.slice(2);
const option = (name: string) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const runs = Number(option("--runs") || 5);
const only = option("--scenario");
const saveBaseline = args.includes("--save-baseline");
const OUTPUT = "artifacts/dashboard-load";
const BASELINE = `${OUTPUT}/baseline`;

type Region = { x: number; y: number; width: number; height: number };

// A region of a screenshot, reduced for comparison.
async function reduce(image: Buffer, region?: Region) {
  let picture = sharp(image);
  if (region) {
    const { width = 1, height = 1 } = await picture.metadata();
    const left = Math.min(Math.round(region.x), width - 1);
    const top = Math.min(Math.round(region.y), height - 1);
    picture = sharp(image).extract({
      left,
      top,
      width: Math.max(1, Math.min(Math.round(region.width), width - left)),
      height: Math.max(1, Math.min(Math.round(region.height), height - top)),
    });
  }
  return picture
    .resize({ width: COMPARE_SIZE, height: COMPARE_SIZE, fit: "fill" })
    .greyscale()
    .raw()
    .toBuffer();
}

// The share of pixels that differ noticeably.
function changed(a: Buffer, b: Buffer) {
  let count = 0;
  for (let index = 0; index < a.length; index++)
    if (Math.abs(a[index]! - b[index]!) > PIXEL_TOLERANCE) count++;
  return count / a.length;
}

// Vercel serves pages and assets with fast Brotli. `next start` only has gzip,
// so local runs compress the same way in front of it.
async function compressingProxy(target: string) {
  const port = await freePort();
  const server = createServer(async (request, response) => {
    const upstream = await fetch(new URL(request.url!, target), {
      method: request.method,
      headers: { "accept-encoding": "identity" },
      redirect: "manual",
    });
    let body: Buffer = Buffer.from(await upstream.arrayBuffer());
    const headers = Object.fromEntries(upstream.headers);
    delete headers["content-length"];
    delete headers["content-encoding"];
    delete headers["transfer-encoding"];
    if (
      /text|javascript|json|svg|xml/.test(headers["content-type"] || "") &&
      body.length > 1024
    ) {
      headers["content-encoding"] = "br";
      body = brotliCompressSync(body, {
        params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
      });
    }
    response.writeHead(upstream.status, headers);
    response.end(body);
  });
  await new Promise<void>((done) => server.listen(port, "localhost", done));
  return { origin: `http://localhost:${port}`, close: () => server.close() };
}

async function sample(browser: Browser, origin: string, scenario: Scenario) {
  const context = await browser.newContext({
    viewport: scenario.viewport,
    deviceScaleFactor: scenario.deviceScaleFactor,
    isMobile: scenario.mobile,
    hasTouch: scenario.mobile,
    colorScheme: "dark",
    timezoneId: VISIT.timezoneId,
    locale: VISIT.locale,
  });
  await context.addInitScript((at) => {
    const offset = Date.parse(at) - Date.now();
    const Real = Date;
    class Visit extends Real {
      constructor(...value: []) {
        if (value.length) super(...value);
        else super(Real.now() + offset);
      }
      static now() {
        return Real.now() + offset;
      }
    }
    globalThis.Date = Visit as DateConstructor;
  }, VISIT.at);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: scenario.latency,
    downloadThroughput: scenario.download,
    uploadThroughput: scenario.upload,
  });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: scenario.cpu });
  // Requests from the same-origin demo frame arrive on this session too.
  // Inline documents and data URLs are reported as requests but use no network.
  const network = new Set<string>();
  let bytes = 0;
  let requests = 0;
  cdp.on("Network.requestWillBeSent", (event) => {
    if (/^https?:/.test(event.request.url)) network.add(event.requestId);
  });
  cdp.on("Network.loadingFinished", (event) => {
    if (!network.has(event.requestId)) return;
    bytes += event.encodedDataLength;
    requests++;
  });
  const frames: { time: number; image: Buffer }[] = [];
  let lastFrameAt = Date.now();
  cdp.on("Page.screencastFrame", (event) => {
    frames.push({
      time: event.metadata.timestamp! * 1000,
      image: Buffer.from(event.data, "base64"),
    });
    lastFrameAt = Date.now();
    void cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId });
  });
  await cdp.send("Page.startScreencast", {
    format: "png",
    maxWidth: scenario.viewport.width * scenario.deviceScaleFactor,
    maxHeight: scenario.viewport.height * scenario.deviceScaleFactor,
    everyNthFrame: 1,
  });
  const start = Date.now();
  // #demo scrolls the dashboard into view, so its lazy frame loads at once.
  await page.goto(`${origin}/#demo`, { waitUntil: "load", timeout: 60_000 });
  // The real dashboard must have drawn itself, whatever covered it meanwhile.
  const demo = page.locator('#demo iframe[src^="/demo"]');
  const frame = await (
    await demo.elementHandle({ timeout: 60_000 })
  )?.contentFrame();
  assert(frame, "The demo frame did not load.");
  // A build that covers the demo with a copy says when the real dashboard has
  // drawn. Older builds draw it directly, so the screen shows when they finish.
  let settled: number | undefined;
  if (await page.locator('#demo iframe[aria-hidden="true"]').count()) {
    await frame.waitForFunction(() => "luxDemoSettled" in window, undefined, {
      timeout: 60_000,
    });
    settled = Date.now();
  } else await frame.waitForLoadState("load", { timeout: 60_000 });
  // Either way, the screen must then stay still for three seconds.
  const quietFrom = Date.now();
  const deadline = Date.now() + 60_000;
  while (
    (Date.now() - lastFrameAt < 3000 || Date.now() - quietFrom < 3000) &&
    Date.now() < deadline
  )
    await page.waitForTimeout(250);
  await cdp.send("Page.stopScreencast");
  const box = await demo.boundingBox();
  assert(box, "The demo frame is not on screen.");
  const last = frames.at(-1);
  assert(last, "The screen recording captured nothing.");
  const scale = scenario.deviceScaleFactor;
  const region = {
    x: Math.max(0, box.x) * scale,
    y: Math.max(0, box.y) * scale,
    width:
      Math.min(box.width, scenario.viewport.width - Math.max(0, box.x)) * scale,
    height:
      Math.min(box.height, scenario.viewport.height - Math.max(0, box.y)) *
      scale,
  };
  // Walk back from the end to the first frame that already looked final.
  const final = await reduce(last.image, region);
  let complete = last.time;
  for (const frame of frames.toReversed()) {
    if (changed(await reduce(frame.image, region), final) > CHANGED_FRACTION)
      break;
    complete = frame.time;
  }
  const look = await demo.screenshot({ animations: "disabled" });
  await context.close();
  return {
    visuallyComplete: Math.max(0, Math.round(complete - start)),
    interactive: settled === undefined ? undefined : settled - start,
    bytes,
    requests,
    look,
  };
}

const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]!
    : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
};

type Summary = {
  medianMs: number;
  samplesMs: number[];
  interactiveMs?: number;
  medianKiB: number;
  requests: number;
  lookDifference: number;
};

await mkdir(BASELINE, { recursive: true });
const servers: { close: () => void }[] = [];
let origin = option("--url");
if (!origin) {
  const app = await startProductionApp(option("--app"));
  servers.push(app);
  const proxy = await compressingProxy(app.origin);
  servers.push(proxy);
  origin = proxy.origin;
}
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const results: {
  command: string;
  origin: string;
  runs: number;
  browserVersion: string;
  measuredAt: string;
  phone?: Summary;
  desktop?: Summary;
} = {
  command: `node ${[relative(".", process.argv[1]!), ...args].join(" ")}`,
  origin,
  runs,
  browserVersion: browser.version(),
  measuredAt: new Date().toISOString(),
};
try {
  for (const scenario of SCENARIOS) {
    if (only && only !== scenario.name) continue;
    const samples = [];
    for (let index = 0; index < runs; index++) {
      const result = await sample(browser, origin, scenario);
      samples.push(result);
      console.log(
        `${scenario.name} #${index + 1}: ${result.visuallyComplete} ms, ` +
          (result.interactive === undefined
            ? ""
            : `real dashboard drawn at ${result.interactive} ms, `) +
          `${Math.round(result.bytes / 1024)} KiB in ${result.requests} requests`,
      );
    }
    const look = samples.at(-1)!.look;
    await writeFile(`${OUTPUT}/${scenario.name}.png`, look);
    const baselineLook = `${BASELINE}/${scenario.name}.png`;
    if (saveBaseline) await writeFile(baselineLook, look);
    const lookDifference = existsSync(baselineLook)
      ? changed(await reduce(await readFile(baselineLook)), await reduce(look))
      : 0;
    const summary: Summary = {
      medianMs: median(samples.map((item) => item.visuallyComplete)),
      samplesMs: samples.map((item) => item.visuallyComplete),
      interactiveMs: samples.every((item) => item.interactive !== undefined)
        ? median(samples.map((item) => item.interactive!))
        : undefined,
      medianKiB: Math.round(median(samples.map((item) => item.bytes)) / 1024),
      requests: median(samples.map((item) => item.requests)),
      lookDifference: Number(lookDifference.toFixed(4)),
    };
    results[scenario.name] = summary;
    console.log(`${scenario.name}: ${JSON.stringify(summary)}`);
  }
} finally {
  await browser.close();
  for (const server of servers) server.close();
}

const report = JSON.stringify(results, null, 2);
await writeFile(`${OUTPUT}/result.json`, report);
if (saveBaseline) await writeFile(`${BASELINE}/result.json`, report);
else if (existsSync(`${BASELINE}/result.json`)) {
  const before: typeof results = JSON.parse(
    await readFile(`${BASELINE}/result.json`, "utf8"),
  );
  for (const { name } of SCENARIOS) {
    const was = before[name]?.medianMs;
    const now = results[name]?.medianMs;
    if (was === undefined || now === undefined) continue;
    console.log(
      `${name}: ${was} ms -> ${now} ms (${Math.round((1 - now / was) * 100)}% faster)`,
    );
  }
}
for (const { name } of SCENARIOS) {
  const difference = results[name]?.lookDifference ?? 0;
  assert(
    difference <= LOOK_TOLERANCE,
    `The ${name} dashboard looks different from the baseline. ` +
      `Compare ${OUTPUT}/${name}.png with ${BASELINE}/${name}.png.`,
  );
}
