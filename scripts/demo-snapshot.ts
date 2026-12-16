// Saves a static copy of the homepage demo's first screen. The homepage shows
// it over the demo frame until the real dashboard has drawn the same screen,
// so a first-time visitor sees the dashboard without waiting for its code.
//
//   bun run build && bun run demo:snapshot && bun run build
//
// The homepage embeds the copy when it is built, so build again after saving
// it. test/demo-cover-browser.ts fails when the copy no longer matches.
//
// The copy is the real dashboard's markup with only the CSS rules it uses.
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { transform } from "lightningcss";
import { chromium, type Browser, type Page } from "playwright";
import sharp from "sharp";
import { freePort } from "./local.ts";

export const DEMO_SNAPSHOT_PATH = "app/demo/demo-snapshot.html";

// Starts the app built in a checkout without a database. The homepage and demo
// need none.
export async function startProductionApp(directory = ".") {
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const child = spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      "start",
      "-p",
      String(port),
      "-H",
      "localhost",
    ],
    {
      cwd: directory,
      env: {
        ...process.env,
        NODE_ENV: "production",
        NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_live_Y2xlcmsubHV4LnRlc3Qk",
        CLERK_SECRET_KEY: "sk_live_local_only",
        APP_ORIGIN: origin,
        DATABASE_URL: "postgres://unused@127.0.0.1:1/unused",
        LUX_CSRF_SECRET: "local-demo-csrf-secret",
        LUX_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString("base64"),
      },
      stdio: ["ignore", "ignore", "inherit"],
    },
  );
  for (let attempt = 0; ; attempt++) {
    try {
      if ((await fetch(`${origin}/demo`)).ok) break;
    } catch {
      // Not listening yet.
    }
    if (attempt === 200) {
      child.kill();
      throw new Error("The production app did not start. Run `bun run build`.");
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { origin, close: () => child.kill() };
}

// Runs in the demo page. Keeps each rule whose element is on the page, then
// writes the page without scripts.
function snapshot() {
  // States the copy never shows. Removing them leaves the element the rule
  // styles, which is what decides whether the rule is kept.
  const states =
    /::?(?:hover|focus(?:-visible|-within)?|active|visited|link|checked|disabled|enabled|placeholder-shown|placeholder|invalid|valid|user-invalid|user-valid|target|indeterminate|open|popover-open|autofill|read-only|read-write|required|optional|defined|modal|fullscreen|backdrop|before|after|marker|selection|first-line|first-letter|file-selector-button|-webkit-[\w-]+|-moz-[\w-]+)(?![\w-])/g;
  const used = (selector: string) => {
    try {
      return Boolean(document.querySelector(selector.replace(states, "")));
    } catch {
      return true;
    }
  };
  // Nothing in the copy can be hovered, focused, or pressed: touches pass
  // through it. Selectors that need one of those states never apply.
  const split = (list: string) => {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    for (let index = 0; index < list.length; index++) {
      const character = list[index];
      if (character === "(") depth++;
      else if (character === ")") depth--;
      else if (character === "," && !depth) {
        parts.push(list.slice(start, index).trim());
        start = index + 1;
      }
    }
    parts.push(list.slice(start).trim());
    return parts;
  };
  const negated = /:not\((?:[^()]|\([^()]*\))*\)/g;
  const interactive = (selector: string) =>
    /:(?:hover|focus|focus-visible|focus-within|active)(?![\w-])/.test(
      selector.replace(negated, ""),
    );
  const reachable = (rule: CSSStyleRule) => {
    if (rule.cssRules.length) return true;
    const selectors = split(rule.selectorText);
    const shown = selectors.filter((selector) => !interactive(selector));
    if (!shown.length) return false;
    if (shown.length < selectors.length) rule.selectorText = shown.join(", ");
    return true;
  };
  // Keeps the rules in order. Text holds grouping preludes, braces, and
  // rules kept whole; style rules wait until custom properties are pruned.
  const kept: (string | CSSStyleRule)[] = [];
  const keep = (list: CSSRuleList) => {
    for (const rule of Array.from(list)) {
      if (rule instanceof CSSStyleRule) {
        if (reachable(rule) && used(rule.selectorText)) kept.push(rule);
      } else if (rule instanceof CSSGroupingRule) {
        const start = kept.length;
        kept.push(`${rule.cssText.slice(0, rule.cssText.indexOf("{"))}{`);
        keep(rule.cssRules);
        if (kept.length === start + 1) kept.pop();
        else kept.push("}");
      } else kept.push(rule.cssText);
    }
  };
  for (const sheet of Array.from(document.styleSheets)) keep(sheet.cssRules);
  // Properties that only act on input or on change draw nothing in a still
  // copy.
  for (const rule of kept)
    if (typeof rule !== "string" && !rule.cssRules.length)
      for (const name of [
        "cursor",
        "transition",
        "transition-property",
        "transition-duration",
        "transition-timing-function",
        "transition-delay",
        "transition-behavior",
        "user-select",
        "-webkit-user-select",
        "touch-action",
        "pointer-events",
        "-webkit-tap-highlight-color",
      ])
        rule.style.removeProperty(name);
  // A custom property stays only if something on the page can read it.
  const custom = (rule: CSSStyleRule) =>
    rule.cssRules.length
      ? []
      : Array.from(rule.style).filter((name) => name.startsWith("--"));
  const without = (rule: CSSStyleRule, names: string[]) =>
    names.reduce(
      (text, name) =>
        text.replace(`${name}: ${rule.style.getPropertyValue(name)};`, ""),
      rule.cssText,
    );
  const references = (text: string) =>
    Array.from(text.matchAll(/var\(\s*(--[\w-]+)/g), (match) => match[1]!);
  const read = new Set<string>();
  const roots = [
    ...kept.map((piece) =>
      typeof piece === "string" ? piece : without(piece, custom(piece)),
    ),
    ...Array.from(document.querySelectorAll("[style]"), (element) =>
      element.getAttribute("style")!,
    ),
  ];
  for (const text of roots) for (const name of references(text)) read.add(name);
  const definitions = new Map<string, string[]>();
  for (const piece of kept)
    if (typeof piece !== "string")
      for (const name of custom(piece))
        definitions.set(name, [
          ...(definitions.get(name) || []),
          piece.style.getPropertyValue(name),
        ]);
  const queue = [...read];
  for (const name of queue)
    for (const value of definitions.get(name) || [])
      for (const next of references(value))
        if (!read.has(next)) {
          read.add(next);
          queue.push(next);
        }
  const css = kept
    .map((piece) => {
      if (typeof piece === "string") return piece;
      const text = without(
        piece,
        custom(piece).filter((name) => !read.has(name)),
      );
      return /\{\s*\}$/.test(text) ? "" : text;
    })
    .join("");
  const root = document.documentElement.cloneNode(true) as HTMLElement;
  root
    .querySelectorAll(
      "script, link, style, noscript, template, next-route-announcer, [hidden]",
    )
    .forEach((element) => element.remove());
  const head = root.querySelector("head")!;
  head
    .querySelectorAll("title, meta:not([charset]):not([name=viewport])")
    .forEach((element) => element.remove());
  // Classes and attributes that no kept rule reads change nothing drawn.
  const unescape = (name: string) =>
    name.replace(/\\([0-9a-fA-F]{1,6}\s?|.)/g, (_, code: string) =>
      /^[0-9a-fA-F]/.test(code) && code.trim().length > 1
        ? String.fromCodePoint(parseInt(code, 16))
        : code,
    );
  const classes = new Set(
    Array.from(css.matchAll(/\.((?:\\[^\n]|[\w-]|[^\p{ASCII}])+)/gu), (match) =>
      unescape(match[1]!),
    ),
  );
  // Attributes in selectors, and those read with attr().
  const attributes = new Set(
    Array.from(css.matchAll(/(?:\[\s*|attr\(\s*)([\w-]+)/g), (match) =>
      match[1]!.toLowerCase(),
    ),
  );
  const drawing = new Set([
    "class",
    "style",
    "href",
    "src",
    "alt",
    "width",
    "height",
    "viewbox",
    "xmlns",
    "d",
    "fill",
    "stroke",
    "stroke-width",
    "stroke-linecap",
    "stroke-linejoin",
    "preserveaspectratio",
    "disabled",
    "lang",
    "charset",
    "name",
    "content",
    "open",
    "colspan",
    "rowspan",
    "dir",
    // Marks the parts the copy redraws for the visitor's clock, and the
    // instant a redrawn date shows.
    "data-ledger",
    "data-at",
  ]);
  for (const element of Array.from(root.querySelectorAll("*"))) {
    for (const { name } of Array.from(element.attributes)) {
      const lower = name.toLowerCase();
      if (
        !drawing.has(lower) &&
        !attributes.has(lower) &&
        (lower.startsWith("aria-") ||
          lower.startsWith("data-") ||
          [
            "id",
            "tabindex",
            "title",
            "role",
            "type",
            "for",
            "autocomplete",
          ].includes(lower))
      )
        element.removeAttribute(name);
    }
    if (!/\[\s*class[\]*^$|~]/.test(css) && element.hasAttribute("class")) {
      const kept = Array.from(element.classList).filter((name) =>
        classes.has(name),
      );
      if (kept.length) element.setAttribute("class", kept.join(" "));
      else element.removeAttribute("class");
    }
  }
  const style = document.createElement("style");
  style.textContent = css;
  head.append(style);
  return `<!DOCTYPE html>${root.outerHTML}`;
}

// The copy must match the real dashboard at every width the homepage shows.
const DESKTOP = { width: 1178, height: 720 };
const PHONE = { width: 364, height: 680 };
const SIZES = [DESKTOP, { width: 744, height: 720 }, PHONE];

// Marks what is drawn at this width. Elements drawn at no width are left out
// of the copy, along with the rules that only style them.
function markDrawn() {
  const drawn = ((window as unknown as { luxDrawn?: Set<Element> }).luxDrawn ??=
    new Set());
  const mark = (element: Element | null) => {
    for (let node = element; node; node = node.parentElement) drawn.add(node);
  };
  for (const element of Array.from(document.body.querySelectorAll("*")))
    if (element.getClientRects().length) mark(element);
  // Elements with display: contents have no box, only their text does.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    range.selectNodeContents(text);
    if (range.getClientRects().length) mark(text.parentElement);
  }
}
function removeUndrawn() {
  const drawn = (window as unknown as { luxDrawn: Set<Element> }).luxDrawn;
  for (const element of Array.from(document.body.querySelectorAll("*")))
    if (!drawn.has(element)) element.remove();
}

const frames = () =>
  new Promise((done) =>
    requestAnimationFrame(() => requestAnimationFrame(done)),
  );

const launch = () =>
  chromium.launch(process.platform === "darwin" ? { channel: "chrome" } : {});

const openDemo = async (page: Page, origin: string) => {
  await page.goto(`${origin}/demo?mode=dark`);
  await page.waitForFunction(() => "luxDemoSettled" in window, undefined, {
    timeout: 60_000,
  });
};

export async function captureDemoSnapshot(browser: Browser, origin: string) {
  const context = await browser.newContext({
    colorScheme: "dark",
    viewport: DESKTOP,
  });
  try {
    const page = await context.newPage();
    await openDemo(page, origin);
    const clock = await page.evaluate(() =>
      (window as unknown as { luxDemoClock: () => unknown }).luxDemoClock(),
    );
    // The dashboard redraws parts of itself when resized, so drawn elements
    // are found in a static copy.
    await page.setContent(await page.evaluate(snapshot));
    for (const size of SIZES) {
      await page.setViewportSize(size);
      await page.evaluate(frames);
      await page.evaluate(markDrawn);
    }
    await page.evaluate(removeUndrawn);
    let html = await page.evaluate(snapshot);
    // Images are part of the copy, so it draws completely in one paint.
    // Lossless WebP keeps every pixel in fewer bytes.
    for (const source of new Set(
      Array.from(html.matchAll(/<img[^>]* src="(\/[^"]+)"/g), (m) => m[1]!),
    )) {
      const bytes = Buffer.from(
        await (await fetch(new URL(source, origin))).arrayBuffer(),
      );
      const webp = await sharp(bytes)
        .webp({ lossless: true, exact: true, effort: 6 })
        .toBuffer();
      html = html.replaceAll(
        `src="${source}"`,
        `src="data:image/webp;base64,${webp.toString("base64")}"`,
      );
    }
    // The browser writes rules out long-hand; minify them.
    html = html.replace(/<style>([\s\S]*?)<\/style>/, (_, css: string) => {
      const { code } = transform({
        filename: "demo-snapshot.css",
        code: Buffer.from(css),
        minify: true,
      });
      return `<style>${code}</style>`;
    });
    for (const [name, count] of Object.entries(LEDGER_MARKS)) {
      const found = html.split(`data-ledger="${name}"`).length - 1;
      if (found !== count)
        throw new Error(
          `The copy has ${found} data-ledger="${name}", not ${count}.`,
        );
    }
    const script = await clockScript(clock);
    return html.replace("</body>", () => `<script>${script}</script></body>`);
  } finally {
    await context.close();
  }
}

// Fails unless the copy draws exactly what the real dashboard draws, at each
// width the homepage shows, for visitors on other days, in other time zones
// and languages.
export async function checkDemoSnapshot(
  browser: Browser,
  origin: string,
  html: string,
) {
  for (const visitor of VISITORS) {
    const context = await browser.newContext({
      colorScheme: "dark",
      timezoneId: visitor.timezoneId,
      locale: visitor.locale,
    });
    try {
      const page = await context.newPage();
      if (visitor.time)
        await page.clock.install({ time: new Date(visitor.time) });
      for (const size of SIZES) {
        await page.setViewportSize(size);
        await openDemo(page, origin);
        const expected = await page.screenshot();
        await page.setContent(html);
        await page.evaluate(frames);
        await compare(
          expected,
          await page.screenshot(),
          `${size.width}-${(visitor.timezoneId ?? "local").replace("/", "-")}`,
        );
      }
    } finally {
      await context.close();
    }
  }
}

// This machine's visitor, then visitors near the edges of a day and a month,
// in time zones far from where the copy was saved.
const VISITORS: { timezoneId?: string; locale?: string; time?: string }[] = [
  {},
  {
    timezoneId: "America/Los_Angeles",
    locale: "en-US",
    time: "2027-03-31T23:50:00-07:00",
  },
  {
    timezoneId: "Pacific/Kiritimati",
    locale: "de-DE",
    time: "2027-01-01T00:10:00+14:00",
  },
  {
    timezoneId: "Asia/Kolkata",
    locale: "ja-JP",
    time: "2027-06-15T12:00:00+05:30",
  },
];

async function compare(expected: Buffer, actual: Buffer, name: string) {
  const difference = await pixelDifference(expected, actual);
  if (difference <= 0.0001) return;
  await mkdir("test-results", { recursive: true });
  await writeFile(`test-results/demo-snapshot-${name}-expected.png`, expected);
  await writeFile(`test-results/demo-snapshot-${name}-actual.png`, actual);
  throw new Error(
    `The copy differs from the dashboard (${name}, ` +
      `${(difference * 100).toFixed(3)}% of pixels). See test-results/.`,
  );
}

// What the copy redraws for the visitor's clock: one of each total, and a
// bar for each of the 30 days.
const LEDGER_MARKS = {
  line: 1,
  "first-day": 1,
  spend: 1,
  "found-total": 1,
  "fixed-total": 1,
  "runs-total": 1,
  found: 30,
  fixed: 30,
  runs: 30,
};

// Runs as the copy is parsed, so its first paint already shows the visitor's
// dates, time zone, and month.
async function clockScript(clock: unknown) {
  const { outputFiles } = await build({
    entryPoints: ["app/demo/demo-snapshot-clock.ts"],
    bundle: true,
    format: "iife",
    globalName: "luxClock",
    minify: true,
    target: "es2020",
    write: false,
  });
  return `${outputFiles[0]!.text}luxClock.redraw(${JSON.stringify(clock).replaceAll("<", "\\u003c")})`;
}

// The share of pixels that differ noticeably between two screenshots.
async function pixelDifference(a: Buffer, b: Buffer) {
  const [left, right] = await Promise.all(
    [a, b].map((image) => sharp(image).removeAlpha().raw().toBuffer()),
  );
  if (!left || !right || left.length !== right.length) return 1;
  let changed = 0;
  for (let index = 0; index < left.length; index += 3) {
    let sum = 0;
    for (let channel = index; channel < index + 3; channel++)
      sum += Math.abs(left[channel]! - right[channel]!);
    if (sum > 48) changed++;
  }
  return changed / (left.length / 3);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const app = await startProductionApp();
  const browser = await launch();
  try {
    const html = await captureDemoSnapshot(browser, app.origin);
    await checkDemoSnapshot(browser, app.origin, html);
    await writeFile(DEMO_SNAPSHOT_PATH, html);
    console.log(
      `Saved ${DEMO_SNAPSHOT_PATH} (${Math.round(html.length / 1024)} KiB).`,
    );
  } finally {
    await browser.close();
    app.close();
  }
}
