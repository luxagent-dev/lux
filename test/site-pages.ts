// What test/search-pages-browser.ts and test/site-details-browser.ts share: the site, its browsers,
// and a walk through its pages.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { BrowserContextOptions } from "playwright";
import { parse } from "yaml";
import { contentPages } from "../app/content-pages.ts";
import { startProductionApp } from "./production-app.ts";
import {
  engine,
  launchSiteBrowser,
  phone as phoneMode,
} from "./site-browser.ts";

export const app = await startProductionApp();
// test/homepage-browser.ts checks what moves.
export const browser = await launchSiteBrowser({ still: true });
export const phone =
  engine === "chrome" ? { ...phoneMode, isMobile: false } : phoneMode;
export const paths = [...Object.keys(contentPages), "blog/bugs-lux-found"];
export const textPages = ["guides", "blog", "privacy", "terms", "support"];
export const file = (path: string) => readFile(`content/${path}.md`, "utf8");
export const facts = (markdown: string) => parse(markdown.split("---")[1]!);

export async function open(
  path: string,
  options: BrowserContextOptions = {},
  engine = browser,
) {
  const context = await engine.newContext(options);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", ({ message }) => errors.push(message));
  await page.goto(`${app.origin}/${path}`);
  await page.waitForLoadState("networkidle");
  return { context, page, errors };
}

/**
 * Goes from the homepage to a post and back, which must feel like one site. Returns what the browser
 * saw move, without the footer's move while one page replaces another.
 */
export async function walk(options: BrowserContextOptions) {
  const { context, page, errors } = await open("", options);
  let fonts = 0;
  let loads = 0;
  page.on("request", (request) => {
    if (request.resourceType() === "font") fonts++;
    if (request.isNavigationRequest()) loads++;
  });
  // Where every part of the top bar is, on every frame. Also where the title, the
  // list and the footer of the blog are, against the first frame that shows them.
  await page.evaluate(() => {
    const seen = new Set<string>();
    const shifts: {
      at: number;
      value: number;
      footer: boolean;
      from: string[];
    }[] = [];
    // From the last frame of one page to the first of the next, where either is so
    // short that its footer is on screen. The footer has another place on the next
    // page, so the browser counts a shift, though nothing moved on either page.
    const swaps: { from: number; to: number }[] = [];
    const visits: { frames: number; parts: number; moved: string[] }[] = [];
    // Where the parts of every page are, from its first frame on. Only Chrome counts shifts itself.
    const jumps: string[] = [];
    let parts: number[] | undefined;
    Object.assign(window, { seen, shifts, swaps, visits, jumps });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        shifts.push({
          at: entry.startTime,
          value: (entry as any).value,
          from: (entry as any).sources.map(
            ({ node, previousRect: a, currentRect: b }: any) =>
              `${location.pathname} ${node?.nodeName}.${node?.className} ${a.y},${a.height} to ${b.y},${b.height}`,
          ),
          footer: (entry as any).sources.every(({ node }: { node?: Node }) =>
            document.querySelector("footer")!.contains(node ?? null),
          ),
        });
    }).observe({ type: "layout-shift" });
    let title = document.querySelector("h1");
    let last = performance.now();
    let short = false;
    let swap: { from: number; to: number } | undefined;
    let first: number[] | undefined;
    const watch = () => {
      const now = performance.now();
      if (swap) swap.to = now;
      swap = undefined;
      const footer = document.querySelector("footer")!;
      const next = document.querySelector("h1");
      if (next !== title) {
        title = next;
        const wasShort = short;
        short = footer.getBoundingClientRect().top < innerHeight;
        if (short || wasShort)
          swaps.push((swap = { from: last, to: Infinity }));
        first = undefined;
        parts = undefined;
        if (location.pathname === "/blog")
          visits.push({ frames: 0, parts: 0, moved: [] });
      }
      last = now;
      if (visits.length) {
        const places = [
          title!,
          ...document.querySelectorAll("main > *, main section"),
          footer,
        ].map((part) => part.getBoundingClientRect().top + scrollY);
        parts ??= places;
        const far = places.findIndex(
          (top, at) => !(Math.abs(top - parts![at]!) <= 1),
        );
        if (far >= 0 || places.length !== parts.length)
          jumps.push(
            `${location.pathname}: part ${far} of ${places.length} from ${parts[far]} to ${places[far]}`,
          );
      }
      if (location.pathname !== "/blog") return;
      const tops = [
        title!,
        ...document.querySelectorAll("main li"),
        footer,
      ].map((part) => part.getBoundingClientRect().top);
      const visit = visits.at(-1)!;
      first ??= tops;
      visit.frames++;
      visit.parts = tops.length;
      if (tops.join() !== first.join())
        visit.moved.push(`${first.join(" ")} to ${tops.join(" ")}`);
    };
    const look = () => {
      watch();
      const slim = innerWidth < 1024 && document.querySelector("main .hero");
      seen.add(
        (slim ? "home " : "regular ") +
          [
            ...document.querySelectorAll(
              ".bar, .bar-box, .bar-box a, .bar-burger",
            ),
          ]
            .map((part) => {
              const { x, y, width, height } = part.getBoundingClientRect();
              return [x, y, width, height].map(Math.round).join(" ");
            })
            .join("; "),
      );
      requestAnimationFrame(look);
    };
    Object.assign(window, { look });
  });
  // Long enough to see a part that moves after the page appears. A busy machine
  // draws few frames, so the time alone is not enough.
  const watchBlog = async (visit: number) => {
    await page.waitForTimeout(800);
    await page.waitForFunction(
      (visit) => (window as any).visits[visit - 1]?.frames > 5,
      visit,
      { timeout: 20_000 },
    );
  };
  const footer = page.getByRole("contentinfo");
  await footer.scrollIntoViewIfNeeded();
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(1200);
  await page.evaluate(() => (window as any).look());
  await footer.getByRole("link", { name: "Blog" }).click();
  await page.getByRole("heading", { level: 1, name: "Blog" }).waitFor();
  const posts = paths.filter((path) => path.startsWith("blog/"));
  const list = page.locator("main li");
  assert.equal(await list.count(), posts.length);
  assert.equal(
    await list.first().locator("..").getAttribute("role"),
    "list",
    "Safari doesn't announce the posts as a list.",
  );
  await watchBlog(1);
  await list
    .getByRole("link", { name: "Six bugs Lux found in our own apps" })
    .click();
  await page
    .getByRole("heading", {
      level: 1,
      name: "Six bugs Lux found in our own apps",
    })
    .waitFor();
  await page.waitForTimeout(800);
  assert.equal(await page.evaluate(() => scrollY), 0);
  await footer.getByRole("link", { name: "Blog" }).click();
  await page.waitForURL(`${app.origin}/blog`);
  await watchBlog(2);
  await page.getByRole("link", { name: "Lux home" }).click();
  await page.waitForURL(`${app.origin}/`);
  await page.getByRole("region", { name: "Product" }).waitFor();
  await page.waitForTimeout(800);
  const { bars, moved, visits, jumps, swaps } = await page.evaluate(() => {
    const { seen, shifts, swaps, visits, jumps } = window as any;
    return {
      swaps: (swaps as { from: number; to: number }[]).map(
        ({ from, to }) => `${Math.round(from)} to ${Math.round(to)}`,
      ),
      jumps: jumps as string[],
      bars: [...(seen as Set<string>)],
      visits: visits as { frames: number; parts: number; moved: string[] }[],
      moved: (
        shifts as {
          at: number;
          value: number;
          footer: boolean;
          from: string[];
        }[]
      ).filter(
        ({ at, footer }) =>
          !footer ||
          !(swaps as { from: number; to: number }[]).some(
            ({ from, to }) => at >= from && at < to,
          ),
      ),
    };
  });
  assert.equal(visits.length, 2);
  for (const { parts, moved } of visits) {
    assert.equal(parts, posts.length + 2);
    assert.deepEqual(
      moved.slice(0, 3),
      [],
      "The blog moved after it appeared.",
    );
  }
  const layouts =
    options.viewport!.width < 1024 ? ["home", "regular"] : ["regular"];
  assert.deepEqual(
    bars.map((bar) => bar.split(" ")[0]),
    layouts,
    `The top bar moved: ${bars.join("\n")}`,
  );
  if (layouts.length === 2) {
    assert.match(bars[0]!, /^home 0 0 390 52;/);
    assert.match(bars[1]!, /^regular 0 0 390 64;/);
  }
  assert.deepEqual(jumps.slice(0, 3), [], "A page moved after it appeared.");
  assert.equal(loads, 0, "A link between public pages reloaded the site.");
  assert.equal(fonts, 0, "The fonts loaded again.");

  // Nothing leads to the guides yet, and their own list still leads to each one.
  await page.goto(`${app.origin}/guides`);
  const guides = paths.filter((path) => path.startsWith("guides/"));
  assert.equal(await list.count(), guides.length);
  assert.equal(
    await list.first().locator("..").getAttribute("role"),
    "list",
    "Safari doesn't announce the guides as a list.",
  );
  for (const [index, path] of guides.entries()) {
    const row = list.nth(index);
    const { title, summary, description } = facts(await file(path));
    assert.equal(
      await row
        .getByRole("link", { name: title, exact: true })
        .getAttribute("href"),
      `/${path}`,
    );
    assert.equal(await row.locator("p").innerText(), summary ?? description);
  }
  await page.getByRole("link", { name: "How to test an MCP server" }).click();
  await page
    .getByRole("heading", { level: 1, name: "How to test an MCP server" })
    .waitFor();
  await page.waitForTimeout(800);
  assert.equal(await page.evaluate(() => scrollY), 0);
  const bar = page.getByRole("banner");
  assert.equal(await bar.getByRole("link", { name: "Dashboard" }).count(), 0);
  await page.getByRole("link", { name: "All guides" }).click();
  await page.waitForURL(`${app.origin}/guides`);

  assert.deepEqual(errors, []);
  await context.close();
  return { moved, swaps };
}
