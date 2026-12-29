// Failures: a page's Markdown and the page disagree; a post is missing from the
// list or the feed; an old address is lost; agents can't read a page at its address
// plus ".md" or find it in llms.txt; search engines can't find it in the
// sitemap; a page lacks its own address, description, or link preview picture; a
// replay shows the wrong step, plays beside another one or when motion is
// reduced, forgets a pause, or takes the keys and swipes of the page; a picture is missing; the log-line demo disagrees with the server's rule; the push demo or
// the guide promises limits the product doesn't have; Copy says it worked when
// it didn't; Back loses the visitor's place; the top bar moves, reloads or loses its links between the homepage
// and a post; the text or the footer leaves its place; or a page breaks the UI policy, logs an error, or scrolls
// sideways.
//
//   bun run build && node test/search-pages-browser.ts
import assert from "node:assert/strict";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import {
  firefox,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from "playwright";
import { parse } from "yaml";
import { longDay, readingMinutes, readPost } from "../app/blog.ts";
import { contentPages } from "../app/content-pages.ts";
import { startProductionApp } from "./production-app.ts";
import {
  desktop,
  engine,
  launchSiteBrowser,
  namedHost,
  outputFor,
  phone as phoneMode,
  TAB,
} from "./site-browser.ts";
import { deploymentRuleSchema } from "../src/deployment-inputs.ts";
import { PREVIEW_CHECKS_PER_PULL } from "../src/preview-checks.ts";
import { checkPage } from "./typeface-audit.ts";

const output = outputFor("search-pages");
await mkdir(output, { recursive: true });
const app = await startProductionApp();
const browser = await launchSiteBrowser();
// Firefox scrolls and keeps its history in its own way, so a run in Chrome tries it too.
const otherBrowser = engine === "chrome" ? await firefox.launch() : undefined;
const shared = JSON.parse(await readFile("ui-policy.json", "utf8"));
// These pages use the homepage's fonts and sizes, from DESIGN.md. The sizes
// follow the window, so they have no fixed list here.
const policy = {
  ...shared,
  fonts: ["sans", "ui", "display", "ui-monospace"],
  colorSchemes: ["dark"],
  typeRules: [],
  exceptions: [
    ...shared.exceptions,
    {
      selector: ".landing, .landing *",
      rules: ["font-size"],
      reason: "Sizes are in rem, and the root size follows the window.",
    },
    {
      selector: ".bar *, .landing > footer *",
      rules: ["text-contrast"],
      reason:
        "The bar floats over the page, so the checker cannot measure what is behind its text. The footer isolates its own layer.",
    },
    {
      selector: ".bar-skip",
      rules: ["viewport-bounds"],
      reason: "The skip link waits above the screen until it has focus.",
    },
    {
      selector: '[aria-label^="Replay of"] button[aria-label*="the replay of"]',
      rules: ["icon-button-tooltip"],
      reason:
        "The button covers the whole picture, as in a video player, and shows its sign on it. It has a name for screen readers.",
    },
    {
      selector: ".bar-burger",
      rules: ["icon-button-tooltip"],
      reason:
        "The menu button is only on narrow screens. It has a name for screen readers.",
    },
    {
      selector: "[data-glide]",
      rules: ["control-gap"],
      reason:
        "The choices of a segmented control touch, so the pointer never leaves it on the way from one to the next.",
    },
    {
      selector: ".sr-only",
      rules: ["content-clipping"],
      reason: "Words for screen readers only.",
    },
  ],
};
const paths = [...Object.keys(contentPages), "blog/bugs-lux-found"];
const textPages = ["guides", "blog", "privacy", "terms", "support"];
const checks: string[] = [];
const read = async (path: string) => (await fetch(app.origin + path)).text();
const file = (path: string) => readFile(`content/${path}.md`, "utf8");
const facts = (markdown: string) => parse(markdown.split("---")[1]!);

async function open(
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

async function agentsAndSearch() {
  const [llms, sitemap] = await Promise.all([
    read("/llms.txt"),
    read("/sitemap.xml"),
  ]);
  assert.match(
    llms,
    /^- \[Guides\]\(https?:\/\/[^/]+\/guides\.md\): how to test apps and MCP servers with Lux$/m,
  );
  assert.equal(sitemap.match(/\/guides<\/loc>/g)?.length, 1);

  for (const [guide, target] of [
    ["beyond-code-review", "model-release-dates"],
    ["keep-bugs-fixed", "model-release-dates"],
    ["claude-code-and-codex", "dailyo"],
  ]) {
    const source = await file(`guides/${guide}`);
    assert.ok(source.includes(`](/blog/bugs-lux-found#${target})`), guide);
  }
  assert.ok(llms.includes("/#pricing)"), "The index links to pricing");
  for (const path of [
    "home",
    "guides",
    "blog",
    "privacy",
    "terms",
    "support",
  ]) {
    const address = `/${path}.md`;
    assert.ok(llms.includes(address), address);
    const response = await fetch(app.origin + address);
    assert.equal(response.status, 200, address);
    assert.match(response.headers.get("content-type")!, /^text\/markdown/);
    const plain = (text: string) =>
      text
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/[^\p{L}\p{N}]+/gu, "")
        .toLowerCase();
    const text = await response.text();
    const { page, context } = await open(path === "home" ? "" : path);
    try {
      const href = await page
        .locator('link[rel="alternate"][type="text/markdown"]')
        .getAttribute("href");
      assert.equal(new URL(href!, app.origin).pathname, address);
      // Read the page's own copy in order, excluding the interactive demos, pictures, and what
      // only shows a question another way.
      const visible = await page.evaluate(
        (path) =>
          (path === "home"
            ? [...document.querySelector("main")!.children].map((part) =>
                part.matches("#product, #features, #fixes")
                  ? part.querySelector("h2")!.parentElement!
                  : part,
              )
            : [
                ...document.querySelectorAll(
                  path === "blog" ? "main" : "main header, main article",
                ),
              ]
          )
            .map((block) => {
              const copy = block.cloneNode(true) as Element;
              if (path === "home")
                for (const part of copy.querySelectorAll(
                  "noscript, [aria-hidden=true]",
                ))
                  part.remove();
              return copy.textContent;
            })
            .join(" "),
        path,
      );
      assert.ok(
        plain(text) === plain(visible),
        `${address} differs from the page`,
      );
    } finally {
      await context.close();
    }
  }
  for (const path of paths) {
    const source = await file(path);
    const { title, description } = facts(source);
    const markdown = await fetch(`${app.origin}/${path}.md`);
    assert.match(markdown.headers.get("content-type")!, /^text\/markdown/);
    const text = await markdown.text();
    const body = source.split("---").slice(2).join("---").trim();
    assert.ok(text.includes(body), `${path}.md is not the page's own text`);
    assert.ok(llms.includes(`/${path}.md`), `${path} is not in llms.txt`);
    assert.ok(sitemap.includes(`/${path}<`), `${path} is not in the sitemap`);
    const html = await read(`/${path}`);
    const heading = /<h1[^>]*>([^<]*)<\/h1>/.exec(html)?.[1];
    assert.equal(heading, title, `${path} has no title`);
    assert.ok(html.includes(description.slice(0, 40)), path);
    assert.match(html, new RegExp(`rel="canonical" href="[^"]*/${path}"`));
    // Every picture and every link to this site works.
    for (const [, link] of source.matchAll(/\]\((\/[^)\s#]+)/g))
      if (link!.startsWith("/bugs/")) await access(`public${link}`);
      else assert.equal((await fetch(app.origin + link)).status, 200, link);
  }
  checks.push("Agents and search engines can find and read every page");
}

// Every page in the sitemap names its own address and has what a link preview
// needs.
async function previews() {
  const sitemap = await read("/sitemap.xml");
  const pages = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(
    ([, address]) => new URL(address!).pathname,
  );
  assert.ok(pages.length > paths.length);
  const descriptions = new Set<string>();
  for (const path of pages) {
    const html = await read(path);
    const found = (pattern: RegExp) => {
      const match = pattern.exec(html)?.[1];
      assert.ok(match, `${path} lacks ${pattern}`);
      return match;
    };
    const canonical = found(/rel="canonical" href="([^"]+)"/);
    assert.equal(new URL(canonical).pathname, path);
    descriptions.add(found(/name="description" content="([^"]+)"/));
    found(/property="og:title" content="([^"]+)"/);
    found(/name="twitter:card" content="(summary_large_image)"/);
    const image = new URL(found(/property="og:image" content="([^"]+)"/));
    const picture = await fetch(app.origin + image.pathname);
    assert.equal(picture.headers.get("content-type"), "image/jpeg", path);
    const twitter = new URL(found(/name="twitter:image" content="([^"]+)"/));
    assert.equal(twitter.href, image.href, path);
    // A post can have its own picture. This one does.
    const { share, shareAlt } = paths.includes(path.slice(1))
      ? facts(await file(path.slice(1)))
      : {};
    if (path === "/blog/bugs-lux-found") assert.ok(share && shareAlt);
    if (share) {
      assert.equal(image.pathname, share);
      assert.equal(
        found(/property="og:image:alt" content="([^"]+)"/),
        shareAlt,
      );
      // The size of a JPEG is in its frame header.
      const bytes = Buffer.from(await picture.arrayBuffer());
      const frame = bytes.indexOf(Buffer.from([0xff, 0xc2]));
      assert.ok(frame > 0);
      assert.deepEqual(
        [bytes.readUInt16BE(frame + 7), bytes.readUInt16BE(frame + 5)],
        [1200, 630],
      );
      for (const hidden of ["Exif", "http://ns.adobe.com", "Photoshop"])
        assert.ok(!bytes.includes(hidden), `${share} has hidden data.`);
    }
  }
  assert.equal(descriptions.size, pages.length, "Two pages share a summary");
  checks.push("Every page names its address and has a link preview");
}

async function limits() {
  const guide = facts(await file("guides/preview-deployments"));
  assert.equal(guide.perPull, PREVIEW_CHECKS_PER_PULL);
  const rule = (maxRunsPerDay?: number) =>
    deploymentRuleSchema.shape.maxRunsPerDay.safeParse(maxRunsPerDay);
  assert.equal(rule().data, guide.defaultPerDay);
  assert.ok(rule(guide.mostPerDay).success);
  assert.ok(!rule(guide.mostPerDay + 1).success);
  checks.push("The preview guide's limits are the product's limits");
}

// Every post is in the list, the feed and the text list, and the pages that
// were there before the blog lead to the post that replaced them.
async function blog() {
  const post = "/blog/bugs-lux-found";
  const files = (await readdir("content/blog")).map((name) =>
    name.slice(0, -3),
  );
  const { context, page, errors } = await open("blog");
  const rows = page.locator("main li");
  const cards = await rows.evaluateAll((cards) =>
    cards.map((card) => {
      const box = card.getBoundingClientRect();
      const link = card.querySelector("a")!;
      return {
        links: card.querySelectorAll("a").length,
        // The corners of a card and its middle all open the post.
        opens: [
          [4, 4],
          [box.width / 2, box.height / 2],
          [box.width - 4, box.height - 4],
        ].every(([x, y]) =>
          link.contains(document.elementFromPoint(box.left + x!, box.top + y!)),
        ),
      };
    }),
  );
  assert.ok(cards.every(({ links, opens }) => links === 1 && opens));
  const response = await fetch(`${app.origin}/blog/rss.xml`);
  assert.match(response.headers.get("content-type")!, /^application\/rss\+xml/);
  const text = await response.text();
  const items = await page.evaluate((text) => {
    const feed = new DOMParser().parseFromString(text, "text/xml");
    if (feed.querySelector("parsererror")) throw new Error("Not a feed.");
    return [...feed.querySelectorAll("item")].map((item) =>
      ["title", "link", "pubDate", "description"].map(
        (name) => item.querySelector(name)!.textContent,
      ),
    );
  }, text);
  assert.equal(await rows.count(), files.length);
  assert.equal(items.length, files.length);
  const days = items.map(([, , day]) => Date.parse(day!));
  assert.deepEqual(
    days,
    days.toSorted((a, b) => b - a),
    "The newest post comes first.",
  );
  assert.deepEqual(
    await rows
      .getByRole("link")
      .evaluateAll((links) =>
        links.map((link) => (link as HTMLAnchorElement).pathname),
      ),
    items.map(([, link]) => new URL(link!).pathname),
  );
  for (const name of files) {
    const {
      title,
      topic,
      summary,
      description,
      author,
      date,
      cover,
      coverAlt,
    } = facts(await file(`blog/${name}`));
    const row = rows.filter({
      has: page.getByRole("link", { name: title, exact: true }),
    });
    assert.equal(
      await row.getByRole("link").getAttribute("href"),
      `/blog/${name}`,
    );
    assert.deepEqual(await row.locator("p").allInnerTexts(), [
      `${longDay(date)} · ${topic}`,
      summary ?? description,
      `${author} · ${readingMinutes(readPost(name))} min read`,
    ]);
    // The post says the same about itself.
    const html = await read(`/blog/${name}`);
    const same = await row.locator("time, p:last-child").allInnerTexts();
    const header = await page.evaluate((html) => {
      const post = new DOMParser().parseFromString(html, "text/html");
      return post.querySelector("article header")!.textContent;
    }, html);
    for (const text of same) assert.ok(header.includes(text), text);
    if (cover) {
      const picture = row.getByRole("img", { name: coverAlt, exact: true });
      assert.equal(await picture.getAttribute("src"), cover);
      // Sharp at two pixels per point in the widest column.
      assert.ok(
        await picture.evaluate(
          (image: HTMLImageElement) => image.naturalWidth >= 1160,
        ),
        cover,
      );
    }
    const item = items.find(([, link]) => link!.endsWith(`/blog/${name}`))!;
    assert.equal(item[0], title);
    assert.equal(new Date(item[2]!).toISOString().slice(0, 10), date);
    assert.equal(item[3], description);
    assert.ok(html.includes('property="og:type" content="article"'), name);
    assert.ok(html.includes(`"article:published_time" content="${date}"`));
    assert.ok(html.includes(`"article:author" content="${author}"`));
    assert.match(
      html,
      /type="application\/rss\+xml" href="[^"]*\/blog\/rss\.xml"/,
    );
  }

  // A topic is the same list with fewer posts. Search engines get it once it
  // differs from the whole blog.
  const topics = new Map<string, number>();
  for (const name of files) {
    const { topic } = facts(await file(`blog/${name}`));
    topics.set(topic, (topics.get(topic) ?? 0) + 1);
  }
  const sitemap = await read("/sitemap.xml");
  for (const [topic, count] of topics) {
    const path = `blog/topic/${topic.toLowerCase().replaceAll(" ", "-")}`;
    await page.goto(`${app.origin}/${path}`);
    await page.getByRole("heading", { level: 1, name: topic }).waitFor();
    assert.equal(await rows.count(), count);
    const alone = count < files.length;
    assert.equal(sitemap.includes(path), alone);
    assert.equal(
      await page.locator('meta[name="robots"][content*="noindex"]').count(),
      alone ? 0 : 1,
    );
    await page.locator("main p a").click();
    await page.waitForURL(`${app.origin}/blog`);
  }
  // Search engines read the same words as people do.
  const data = async (path: string) => {
    const html = await read(path);
    const text = /<script type="application\/ld\+json">(.*?)<\/script>/s.exec(
      html,
    )![1]!;
    assert.ok(!text.includes("<"));
    const canonical = /rel="canonical" href="([^"]+)"/.exec(html)![1]!;
    return { ...JSON.parse(text), canonical };
  };
  const list = await data("/blog");
  assert.equal(list["@type"], "Blog");
  assert.equal(list.url, list.canonical);
  assert.equal(list.publisher.name, "Lux");
  assert.equal(list.blogPost.length, files.length);
  for (const name of files) {
    const source = facts(await file(`blog/${name}`));
    const entry = await data(`/blog/${name}`);
    const origin = new URL(entry.canonical).origin;
    assert.equal(entry["@type"], "BlogPosting");
    assert.equal(entry.url, entry.canonical);
    assert.equal(entry.headline, source.title);
    assert.equal(entry.description, source.description);
    assert.equal(entry.datePublished, source.date);
    assert.equal(entry.dateModified, source.updated ?? source.date);
    assert.deepEqual(entry.author, { "@type": "Person", name: source.author });
    assert.equal(entry.publisher.name, "Lux");
    if (source.share) assert.equal(entry.image, origin + source.share);
    assert.ok(
      list.blogPost.some(({ url }: { url: string }) => url === entry.url),
    );
  }

  const nowhere = await fetch(`${app.origin}/blog/topic/no-such-topic`);
  assert.equal(nowhere.status, 404);

  for (const old of ["/results", "/bugs", "/accuracy"])
    for (const type of ["", ".md"]) {
      const moved = await fetch(app.origin + old + type, {
        redirect: "manual",
      });
      assert.equal(moved.status, 308, old + type);
      const { pathname } = new URL(moved.headers.get("location")!, app.origin);
      assert.equal(pathname, post + type);
      assert.equal((await fetch(app.origin + pathname)).status, 200);
    }
  assert.equal((await fetch(`${app.origin}/blog/no-such-post`)).status, 404);
  await page.goto(`${app.origin}/results#dailyo`);
  assert.ok(page.url().endsWith(`${post}#dailyo`));
  await page.waitForFunction(() => {
    const { top } = document.getElementById("dailyo")!.getBoundingClientRect();
    return top >= 0 && top < 200;
  });
  assert.deepEqual(errors, []);
  await context.close();
  checks.push(
    "The list and the feed have every post, and old links lead there",
  );
}

const REPLAYS = "blog/bugs-lux-found";
/** One replay of the post, and what it shows. */
function replayParts(page: Page, index: number) {
  const replay = page
    .locator("main section")
    .nth(index)
    .getByRole("group", {
      name: /^Replay of /,
    });
  const slider = replay.getByRole("slider");
  return {
    replay,
    slider,
    picture: replay.getByRole("button", { name: / the replay of / }),
    take: (name: string) => replay.getByRole("button", { name, exact: true }),
    step: async () => Number(await slider.getAttribute("aria-valuenow")),
    playing: () => replay.getByRole("button", { name: /^Pause / }).count(),
    /** How far each part of the bar is filled, added up. */
    place: () =>
      slider
        .locator("[data-fill]")
        .evaluateAll((fills) =>
          fills.reduce(
            (sum, fill) =>
              sum + parseFloat((fill as HTMLElement).style.width) / 100,
            0,
          ),
        ),
    show: () =>
      replay.evaluate((part) =>
        part.scrollIntoView({ block: "center", behavior: "instant" }),
      ),
  };
}

// With reduced motion nothing plays until it is asked to, and the keyboard
// reaches every step.
async function replays() {
  const { context, page, errors } = await open(REPLAYS, {
    reducedMotion: "reduce",
  });
  // Firefox gives the same place a height that differs by 0.00006px from one time to the next.
  const heights = () =>
    page
      .getByRole("group", { name: /^Replay of / })
      .evaluateAll((all) =>
        all.map(
          (replay) =>
            Math.round(replay.getBoundingClientRect().height * 100) / 100,
        ),
      );
  const before = await heights();
  assert.equal(before.length, 6);
  for (let index = 0; index < 6; index++) {
    const { replay, slider, take, step } = replayParts(page, index);
    await replay.scrollIntoViewIfNeeded();
    for (const name of ["The bug", "After the fix"]) {
      await take(name).focus();
      await page.keyboard.press("Enter");
      assert.equal(await take(name).getAttribute("aria-pressed"), "true");
      const steps = Number(await slider.getAttribute("aria-valuemax"));
      await slider.focus();
      for (let at = 1; at <= steps; at++) {
        assert.equal(await step(), at);
        assert.equal(
          await slider.getAttribute("aria-valuetext"),
          await replay.locator('[aria-current="step"]:visible').innerText(),
        );
        const shown = replay.locator("img[data-shown]");
        assert.equal(await shown.count(), 1);
        assert.ok(await shown.getAttribute("alt"));
        await page.waitForFunction(
          (image) => (image as HTMLImageElement).naturalWidth > 0,
          await shown.elementHandle(),
        );
        assert.equal(
          await shown.evaluate((image) => getComputedStyle(image).opacity),
          "1",
        );
        await page.keyboard.press("ArrowRight");
      }
      assert.equal(await step(), 1, "The bar starts again after the end.");
    }
  }
  assert.deepEqual(await heights(), before, "A replay changed its height.");
  assert.equal(await page.getByRole("button", { name: /^Pause / }).count(), 0);
  // Asked to, it plays, and pauses and plays again.
  const first = replayParts(page, 0);
  await first.show();
  for (const playing of [1, 0, 1]) {
    await first.picture.click();
    await page.waitForTimeout(500);
    assert.equal(await first.playing(), playing);
  }
  assert.deepEqual(errors, []);
  await context.close();
  checks.push("The keyboard reaches each step, before and after each fix");
}

// One replay plays at a time, by itself, and starts again after its last step.
async function playing(name: string, options: BrowserContextOptions) {
  const { context, page, errors } = await open(REPLAYS, options);
  const first = replayParts(page, 1);
  const second = replayParts(page, 2);
  const pauses = page.getByRole("button", { name: /^Pause / });
  const press = async (part: Locator, at?: { x: number; y: number }) =>
    name === "phone"
      ? part.tap({ position: at })
      : part.click({ position: at });
  assert.equal(await pauses.count(), 0, "Nothing is in view yet.");
  // Pictures far down the page wait until someone comes near.
  assert.equal(
    await page
      .locator("main section")
      .nth(5)
      .locator("img")
      .first()
      .evaluate((image: HTMLImageElement) => image.naturalWidth),
    0,
  );
  await first.show();
  await pauses.waitFor();
  assert.equal(await first.playing(), 1);
  await page.waitForFunction(
    (slider) => slider.getAttribute("aria-valuenow") === "3",
    await first.slider.elementHandle(),
    // A frame moves it on by a tenth of a second at most, so a busy machine takes longer.
    { timeout: 30_000 },
  );
  await page.waitForFunction(
    (slider) => slider.getAttribute("aria-valuenow") === "1",
    await first.slider.elementHandle(),
    // A frame moves it on by a tenth of a second at most, so a busy machine takes longer.
    { timeout: 30_000 },
  );
  assert.equal(
    await first.take("The bug").getAttribute("aria-pressed"),
    "true",
  );

  // A pause stays, also after the page was somewhere else.
  await press(first.picture);
  assert.equal(await first.playing(), 0);
  const stopped = await first.place();
  await second.show();
  await pauses.waitFor();
  assert.equal(await second.playing(), 1);
  assert.equal(await pauses.count(), 1);
  await first.show();
  await page.waitForTimeout(700);
  assert.equal(await first.playing(), 0);
  assert.equal(await first.place(), stopped);

  // A step, and a place on the bar, are one press away. The pause still holds.
  const size = (await first.slider.boundingBox())!;
  const middle = size.y + size.height / 2;
  await press(first.slider, { x: size.width * 0.5, y: size.height / 2 });
  assert.equal(await first.step(), 2);
  if (name === "desktop") {
    await first.replay.getByRole("button", { name: /^Press Search/ }).click();
    assert.equal(await first.step(), 3);
    // The bar follows the pointer both ways.
    await page.mouse.move(size.x + size.width * 0.1, middle);
    await page.mouse.down();
    const places: number[] = [];
    for (const at of [0.4, 0.9, 0.6, 0.2]) {
      await page.mouse.move(size.x + size.width * at, middle, { steps: 5 });
      places.push(await first.place());
    }
    await page.mouse.up();
    const [a, b, c, d] = places as [number, number, number, number];
    assert.ok(a < b && b > c && c > d, `The bar went ${places.join(", ")}`);
    await page.mouse.move(size.x + size.width * 0.9, middle);
    assert.equal(await first.place(), d, "The bar let go.");

    // The button shows under the mouse, and goes when the mouse rests.
    const button = first.picture.locator("span").first();
    const fades = async (opacity: string) =>
      page.waitForFunction(
        ([part, opacity]) =>
          getComputedStyle(part as Element).opacity === opacity,
        [await button.elementHandle(), opacity] as const,
        // A mouse that rests hides it after 1.6 seconds, and it fades for 0.2.
        { timeout: 5000 },
      );
    // It goes with the mouse at once. The timer for a mouse that rests must not
    // hide it here, so that timer never ends meanwhile.
    await page.evaluate(() => {
      const real = window.setTimeout;
      Object.assign(window, { real });
      window.setTimeout = ((run: () => void, time?: number) =>
        time === 1600 ? 0 : real(run, time)) as typeof setTimeout;
    });
    await first.picture.hover({ position: { x: 20, y: 20 } });
    await first.picture.click();
    await fades("1");
    await page.mouse.move(5, 5);
    await fades("0");
    await page.evaluate(() => {
      window.setTimeout = (window as any).real;
    });
    await first.picture.hover();
    await fades("1");
    await fades("0");

    // The keys work while the replay has focus, and nowhere else.
    await first.slider.focus();
    await page.keyboard.press("Space");
    assert.equal(await first.playing(), 0);
    await page.keyboard.press("Home");
    assert.equal(await first.step(), 1);
    await page.keyboard.press("ArrowRight");
    assert.equal(await first.step(), 2);
    await page.keyboard.press("ArrowLeft");
    assert.equal(await first.step(), 1);
    const top = await page.evaluate(() => scrollY);
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await page.keyboard.press("Space");
    // The time counts from when the browser draws again.
    await page.evaluate(async () => {
      for (let frame = 0; frame < 2; frame++)
        await new Promise((done) => requestAnimationFrame(done));
    });
    await page.waitForTimeout(700);
    assert.ok((await page.evaluate(() => scrollY)) > top, "Space scrolls.");
    assert.equal(await first.playing(), 0);
  }
  assert.deepEqual(
    await first.slider.evaluate((bar) => [
      getComputedStyle(bar).touchAction,
      getComputedStyle(bar.parentElement!.querySelector("[aria-label^=P]")!)
        .touchAction,
    ]),
    ["none", "auto"],
    "The bar keeps a drag to itself, and the picture lets the page scroll.",
  );
  assert.deepEqual(errors, []);
  await context.close();
  checks.push(`${name}: one replay plays at a time, and does as it is told`);
}

// The table of contents folds, every section has its own address, and the
// pointer or the keyboard finds a link to it beside the heading.
async function postPage(name: string, options: typeof desktop) {
  const { context, page, errors } = await open(REPLAYS, options);
  const box = page.getByRole("navigation", { name: "Table of contents" });
  const button = box.getByRole("button", { name: "Table of contents" });
  const links = box.getByRole("link");
  const headings = page.locator("main section h2");
  assert.deepEqual(await links.allInnerTexts(), await headings.allInnerTexts());
  const heights = await links.evaluateAll((all) =>
    all.map((link) => link.getBoundingClientRect().height),
  );
  assert.ok(Math.min(...heights) >= 24);
  // From the title of the box to each link, every line is the same step.
  const middles = await box.evaluate((box) =>
    [
      box.querySelector("button")!.firstChild!,
      ...box.querySelectorAll("a"),
    ].map((line) => {
      const range = document.createRange();
      range.selectNodeContents(line);
      const { top, bottom } = range.getBoundingClientRect();
      return (top + bottom) / 2;
    }),
  );
  for (const [index, middle] of middles.slice(1).entries())
    assert.ok(Math.abs(middle - middles[index]! - 25) <= 1, middles.join(" "));
  const row = (await button.boundingBox())!;
  const whole = (await box.boundingBox())!;
  assert.ok(whole.width - row.width <= 2, "The whole first row is a button.");
  await button.focus();
  for (const [key, open] of [
    ["Enter", false],
    ["Space", true],
    ["Space", false],
  ] as const) {
    await page.keyboard.press(key);
    assert.equal(await button.getAttribute("aria-expanded"), String(open));
    assert.equal(await links.count(), open ? heights.length : 0);
  }
  await page.keyboard.press(TAB);
  assert.equal(
    await box.evaluate((box) => box.contains(document.activeElement)),
    false,
    "Tab reaches a folded link.",
  );
  await button.click();

  // Under the bar, and not far from it.
  const lands = (id: string) =>
    page.waitForFunction((id) => {
      const { top } = document.getElementById(id)!.getBoundingClientRect();
      const bar = document
        .querySelector(".bar-box")!
        .getBoundingClientRect().bottom;
      return top >= bar && top < bar + 90;
    }, id);
  const ids = await headings.evaluateAll((all) => all.map(({ id }) => id));
  assert.ok(ids.includes("the-right-city-is-marked-wrong"));
  await links.nth(3).click();
  await page.waitForURL(`**/${REPLAYS}#${ids[3]}`);
  await lands(ids[3]!);
  for (const id of ["dailyo", "model-release-dates", ids[4]!]) {
    await page.goto("about:blank");
    await page.goto(`${app.origin}/${REPLAYS}#${id}`);
    await lands(id);
  }

  const mark = page.getByRole("link", { name: "Link to this section" });
  if (name === "phone") assert.equal(await mark.count(), 0);
  else {
    const heading = headings.nth(1);
    const link = page.locator('a[aria-label="Link to this section"]').nth(1);
    const shown = async () => {
      await page.waitForTimeout(350);
      return link.evaluate((link) => getComputedStyle(link).opacity);
    };
    // A fade takes longer than its own time on a busy machine.
    const fades = async (opacity: string, color?: string) =>
      page.waitForFunction(
        ([link, opacity, color]) => {
          const style = getComputedStyle(link as Element);
          return style.opacity === opacity && (!color || style.color === color);
        },
        [await link.elementHandle(), opacity, color] as const,
        { timeout: 5000 },
      );
    const ink = await heading.evaluate((h) => getComputedStyle(h).color);
    await heading.scrollIntoViewIfNeeded();
    await page.mouse.move(5, 500);
    await fades("0");
    const before = (await heading.boundingBox())!;
    await heading.hover();
    await fades("1");
    assert.deepEqual(await heading.boundingBox(), before);
    // On the way from the heading to the link it never goes.
    for (const x of [2, -4, -12, -20]) {
      await page.mouse.move(before.x + x, before.y + before.height / 2);
      assert.equal(await shown(), "1", `${x}px`);
    }
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForURL(`**/${REPLAYS}#${ids[1]}`);
    await page.mouse.move(5, 500);
    await page.keyboard.press(TAB);
    await link.focus();
    await fades("1", ink);
    const looks = () =>
      link.evaluate((link) => {
        const { color, outlineStyle } = getComputedStyle(link);
        const ink = getComputedStyle(link.parentElement!.querySelector("h2")!);
        return {
          light: color === ink.color,
          outlined: outlineStyle !== "none",
        };
      });
    assert.deepEqual(await looks(), { light: true, outlined: true });
    await link.blur();
    await heading.hover();
    // The page went to the section, so the heading has a new place.
    const now = (await heading.boundingBox())!;
    await fades("1", "rgb(133, 133, 133)");
    await page.mouse.move(now.x - 20, now.y + now.height / 2);
    await fades("1", ink);

    // "Blog / Product" stays in view, and ends before the footer.
    const place = page.getByRole("navigation", { name: "Blog", exact: true });
    for (const top of [0, 2500, 1e6]) {
      await page.evaluate((top) => scrollTo({ top, behavior: "instant" }), top);
      await page.waitForTimeout(100);
      const at = (await place.boundingBox())!;
      const end = (await page.getByRole("contentinfo").last().boundingBox())!;
      assert.ok(at.y > 50 && at.y + at.height < 900, `${top}: ${at.y}`);
      assert.ok(at.y + at.height < end.y);
    }
  }
  assert.deepEqual(errors, []);
  await context.close();
  checks.push(`${name}: the contents of a post fold, and sections have links`);
}

async function logLine() {
  const { context, page } = await open("guides/test-mcp-server");
  const id = page.getByRole("textbox", { name: "ID in the log line" });
  for (const [value, answer] of [
    ["abc", "Right. The status is 200."],
    ["404-b", "Wrong. The status is 200. 404 is part of the ID."],
    ["600", "Right. The status is 200."],
    ["", "Right. The status is 200."],
    ["x500", "Right. The status is 200."],
    ["599", "Wrong. The status is 200. 599 is part of the ID."],
  ]) {
    await id.fill(value!);
    await page.getByText(answer!, { exact: true }).waitFor();
  }
  await page.screenshot({ path: `${output}/log line.png` });
  await context.close();
  checks.push("The log-line demo follows the server's rule");
}

async function pushes() {
  const { context, page } = await open("guides/preview-deployments");
  const push = page.getByRole("button", { name: "Push a commit" });
  await push.scrollIntoViewIfNeeded();
  await page.getByText("Lux results for commit 3f9a1c2").waitFor();
  await page.getByText("Tested. Found a bug.").waitFor();
  await push.evaluate(async (button: HTMLButtonElement) => {
    button.click();
    // Let React render the running test before the browser can fire its timer.
    await Promise.resolve();
    button.click();
  });
  await page.getByText("Stopped. A newer commit replaced it.").waitFor();
  await page.getByText("Lux results for commit 60c4e9a").waitFor();
  assert.equal(await page.getByText(/^Lux results for commit /).count(), 1);
  while (await push.count()) await push.click();
  await page
    .getByText(
      `Skipped. This pull request used its ${PREVIEW_CHECKS_PER_PULL} checks for today.`,
    )
    .waitFor();
  await page
    .getByText(
      `${PREVIEW_CHECKS_PER_PULL} of ${PREVIEW_CHECKS_PER_PULL} checks used today`,
    )
    .waitFor();
  await page.screenshot({ path: `${output}/pushes.png` });
  await context.close();
  checks.push(
    "The push demo stops old tests, keeps one comment, and has a limit",
  );
}

async function copying() {
  const path = "guides/claude-code-and-codex";
  const { context, page } = await open(path);
  // Only Chrome lets a test read the clipboard. Elsewhere, what the browser agreed to write counts.
  if (engine === "chrome")
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: app.origin,
    });
  else
    await page.evaluate(() => {
      const write = navigator.clipboard.writeText.bind(navigator.clipboard);
      let written = "";
      navigator.clipboard.writeText = async (text) => {
        await write(text);
        written = text;
      };
      navigator.clipboard.readText = async () => written;
    });
  const copy = page.getByRole("button", { name: "Copy command" }).first();
  await copy.click();
  await page.getByRole("button", { name: "Copied" }).waitFor();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok((await file(path)).includes(copied) && copied.length > 10);
  await page.getByText("Codex", { exact: true }).click();
  await page.getByText(/codex mcp add/).waitFor();
  await context.close();

  const blocked = await open(path);
  await blocked.page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error("Blocked"));
  });
  await blocked.page
    .getByRole("button", { name: "Copy command" })
    .first()
    .click();
  assert.equal(
    await blocked.page.evaluate(() => getSelection()!.toString().trim()),
    copied,
  );
  assert.equal(
    await blocked.page.getByRole("button", { name: "Copied" }).count(),
    0,
  );
  await blocked.context.close();
  checks.push("Copy works, and selects the text when copying is blocked");
}

const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
async function looks(name: string, options: BrowserContextOptions) {
  const problems: string[] = [];
  for (const path of [...paths, ...textPages, "no/such/page"]) {
    const { context, page, errors } = await open(path, {
      ...options,
      reducedMotion: "reduce",
    });
    const file = `${output}/${path.replaceAll("/", " ")} ${name}`;
    await page.screenshot({ path: `${file}.png`, fullPage: true });
    const report = await checkPage(page, policy);
    await writeFile(`${file}.json`, JSON.stringify(report, null, 2));
    problems.push(
      ...report.findings.map(
        ({ rule, message, selector }) =>
          `${path}: ${rule}: ${message} ${selector}`,
      ),
      ...errors.map((error) => `${path}: ${error}`),
    );
    if ((await sideways(page)) > 0) problems.push(`${path} scrolls sideways`);
    const wide = await page.locator("main img").evaluateAll((images) =>
      images
        .filter((image) => {
          const box = image.getBoundingClientRect();
          return box.left < 0 || box.right > innerWidth;
        })
        .map((image) => image.getAttribute("src")),
    );
    if (wide.length) problems.push(`${path} cuts off ${wide.join(", ")}`);
    await context.close();
  }
  assert.equal(problems.join("\n"), "", name);
  checks.push(`Every page follows the UI policy: ${name}`);
}

// Going from the homepage to a post and back must feel like one site.
async function oneSite(name: string, options: BrowserContextOptions) {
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
      seen.add(
        [...document.querySelectorAll(".bar, .bar-box, .bar-box a")]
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
  assert.equal(bars.length, 1, `The top bar moved: ${bars.join("\n")}`);
  assert.deepEqual(jumps.slice(0, 3), [], "A page moved after it appeared.");
  const shift = moved.reduce((sum, { value }) => sum + value, 0);
  assert.ok(
    shift < 0.01,
    `The page jumped by ${shift}: ${JSON.stringify(moved)}. Pages changed at ${swaps.join(", ")}.`,
  );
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
  checks.push(`${name}: the top bar stays in place from page to page`);
}

// What moved the page, so a failure shows it. The two trips to the console stay together.
function traceSectionLinks() {
  const events: unknown[] = [];
  const controller = new AbortController();
  const record = (source: string) => {
    const sections =
      source === "scroll"
        ? undefined
        : [...document.querySelectorAll("main section[id]")].map((section) => [
            section.id,
            section.getBoundingClientRect().top + scrollY,
            section.clientHeight,
          ]);
    events.push({
      ms: Math.round(performance.now()),
      source,
      path: location.pathname,
      hash: location.hash,
      y: scrollY,
      saved: history.state?.top,
      bottom: sections && document.documentElement.scrollHeight - innerHeight,
      sections,
    });
  };
  for (const type of ["click", "popstate", "scroll", "scrollend"])
    window.addEventListener(type, () => record(type), {
      signal: controller.signal,
    });
  const original = window.scrollTo;
  window.scrollTo = new Proxy(original, {
    apply(target, receiver, args) {
      record(`scrollTo ${JSON.stringify(args)} ${new Error().stack}`);
      return Reflect.apply(target, receiver, args);
    },
  });
  return () => {
    record("stop");
    controller.abort();
    window.scrollTo = original;
    return events;
  };
}

// Back returns to the place the visitor left, though the page they come from is
// shorter. The mistake depends on timing, so this tries many times.
async function goingBack(
  name: string,
  options: BrowserContextOptions,
  engine = browser,
) {
  const { context, page, errors } = await open("", options, engine);
  const place = () => page.evaluate(() => scrollY);
  const scrollTop = (top: number) =>
    page.evaluate((top) => scrollTo({ top, behavior: "instant" }), top);
  // Playwright's own click would scroll to the link first.
  const follow = (link: string) =>
    page.evaluate((link) => {
      const links = [...document.querySelectorAll("a")];
      links.findLast((a) => a.textContent.trim() === link)!.click();
    }, link);
  const home = page.getByRole("region", { name: "Product" });
  const leaveBy = async (link: string) => {
    await follow(link);
    await page.waitForURL((address) => address.pathname !== "/");
  };
  const near = (is: number, was: number, what: string) =>
    assert.ok(Math.abs(is - was) < 4, `${what}: ${is}, not ${was}.`);

  const toSection = () =>
    page.evaluate(() =>
      document.querySelector<HTMLElement>('main a[href="#console"]')!.click(),
    );

  // A busy browser can report the same position twice mid-scroll. Check that
  // the console has reached its target before recording the position.
  const scrollEnd = async () => {
    const position = await page.evaluate(async () => {
      const until = performance.now() + 20_000;
      const box = (part: Element) => part.getBoundingClientRect();
      const atConsole = () => {
        // The live console takes the place of the server's copy when its code arrives.
        const target = document.getElementById("console")!;
        // On a wide screen the console is zoomed, and the space above it with it.
        const { scrollMarginTop } = getComputedStyle(target);
        const margin = parseFloat(scrollMarginTop) * target.currentCSSZoom;
        return Math.abs(box(target).top - margin) < 4;
      };
      // A whole second in one place, in which the page was drawn.
      for (let still = 0, last = -1; still < 10;) {
        if (performance.now() > until) return null;
        await new Promise((done) => setTimeout(done, 100));
        await new Promise((done) => requestAnimationFrame(done));
        still = last === scrollY && atConsole() ? still + 1 : 0;
        last = scrollY;
      }
      return scrollY;
    });
    assert.ok(
      position !== null,
      `${name}: 20 seconds after a section link, the page is at ${await place()} and not at rest in the section.`,
    );
    return position;
  };

  for (const link of ["Support", "Privacy", "Terms", "Blog"])
    for (const [round, start] of [
      "end",
      "middle",
      "section",
      "end",
      "still scrolling",
      "middle",
    ].entries()) {
      // Some rounds start on a fresh page, which still has parts to load.
      if (round % 3 === 0) {
        await page.goto(`${app.origin}/`);
        await home.waitFor();
      }
      if (start === "end") await scrollTop(1e6);
      else if (start === "middle") await scrollTop(2500);
      else {
        await scrollTop(0);
        await toSection();
      }
      if (start === "section") await scrollEnd();
      else await page.waitForTimeout(start === "still scrolling" ? 250 : 400);
      // The click can beat the first scroll event. Read the position at the
      // click, then follow any remaining motion until the homepage goes away.
      const lastPosition = await page.evaluateHandle(() => {
        const before = scrollY;
        let clicked: number | undefined;
        let top = before;
        const record = () => {
          if (document.querySelector("#product")) top = scrollY;
        };
        addEventListener(
          "click",
          () => {
            clicked = scrollY;
            record();
          },
          { capture: true, once: true },
        );
        addEventListener("scroll", record);
        return () => {
          removeEventListener("scroll", record);
          return { before, clicked, left: top };
        };
      });
      const moves =
        start === "still scrolling"
          ? await page.evaluateHandle(traceSectionLinks)
          : undefined;
      await leaveBy(link);
      const { before, clicked, left } = await lastPosition.evaluate((read) =>
        read(),
      );
      await lastPosition.dispose();
      await page.waitForTimeout(round % 2 ? 400 : 100);
      const what = `${name}, ${link} from ${start}, round ${round + 1}`;
      assert.ok(clicked !== undefined, `${what}, no click recorded`);
      if (start !== "still scrolling") {
        near(clicked, before, `${what}, at the click`);
        near(left, clicked, `${what}, before leaving`);
      }
      const top = await place();
      const trace =
        moves && JSON.stringify(await moves.evaluate((stop) => stop()));
      await moves?.dispose();
      near(top, 0, `${what}, the top of the page ${trace ?? ""}`);
      await page.goBack();
      await home.waitFor();
      await page.waitForTimeout(500);
      near(await place(), left, `${what}, back`);
    }

  // Someone scrolls on while the next page is still on its way.
  let arrive!: () => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  await page.route(/\/support\?_rsc=/, async (route) => {
    await arrived;
    await route.continue();
  });
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await scrollTop(500);
  await page.waitForTimeout(400);
  await follow("Support");
  await page.waitForTimeout(700);
  assert.equal(new URL(page.url()).pathname, "/");
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        addEventListener("scroll", () => done(), { once: true });
        scrollTo({ top: 1100, behavior: "instant" });
      }),
  );
  arrive();
  await page.waitForURL("**/support");
  await page.waitForTimeout(300);
  await page.goBack();
  await home.waitFor();
  await page.waitForTimeout(500);
  near(await place(), 1100, `${name}, back to where a late scroll ended`);
  await page.unroute(/\/support\?_rsc=/);

  // The same when the scroll never rests and the next page takes long. The place changes with every
  // frame then, more often than a browser lets a page change its history.
  let arriveLate!: () => void;
  const late = new Promise<void>((resolve) => (arriveLate = resolve));
  await page.route(/\/support\?_rsc=/, async (route) => {
    await late;
    await route.continue();
  });
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await scrollTop(500);
  await page.waitForTimeout(400);
  await follow("Support");
  await page.evaluate(() => {
    let last = 0;
    const seen = () => {
      if (location.pathname === "/") last = scrollY;
    };
    addEventListener("scroll", seen);
    Object.assign(window, { lastPlace: () => last });
    requestAnimationFrame(function on() {
      if (location.pathname !== "/") return;
      scrollBy({ top: 3, behavior: "instant" });
      requestAnimationFrame(on);
    });
  });
  // Longer than the five seconds after which the place was once saved late.
  await page.waitForTimeout(5500);
  arriveLate();
  await page.waitForURL("**/support");
  await page.waitForTimeout(300);
  const lastPlace = await page.evaluate(() =>
    (window as unknown as { lastPlace: () => number }).lastPlace(),
  );
  assert.ok(lastPlace > 500, "It scrolled on.");
  await page.goBack();
  await home.waitFor();
  await page.waitForTimeout(500);
  near(await place(), lastPlace, `${name}, back to where a long scroll was`);
  await page.unroute(/\/support\?_rsc=/);

  // A link opened in another tab leaves this page as it is. Its saves must not use up the few that
  // Safari allows before the next link.
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await scrollTop(300);
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    const link = [...document.querySelectorAll("a")].findLast(
      (link) => link.textContent.trim() === "Blog",
    )!;
    // Only what this page does with the press, without a new tab.
    addEventListener("click", (event) => event.preventDefault(), {
      once: true,
    });
    link.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        metaKey: true,
        ctrlKey: true,
      }),
    );
  });
  const far = await page.evaluate(async () => {
    for (let frame = 0; frame < 130; frame++) {
      scrollBy({ top: 12, behavior: "instant" });
      await new Promise((done) => requestAnimationFrame(done));
    }
    return scrollY;
  });
  await leaveBy("Blog");
  await page.waitForTimeout(300);
  await page.goBack();
  await home.waitFor();
  await page.waitForTimeout(500);
  near(await place(), far, `${name}, back after a link in another tab`);

  // A link to a section is a step of its own, and Back from it doesn't reload.
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await page.waitForTimeout(400);
  const trace = await page.evaluateHandle(traceSectionLinks);
  let section: number;
  try {
    await scrollTop(200);
    await page.waitForTimeout(200);
    await toSection();
    section = await scrollEnd();
    // The same link works again after the visitor scrolls on.
    await scrollTop(section + 700);
    await page.waitForTimeout(200);
    await toSection();
    await page.waitForTimeout(100);
    await scrollEnd();
    near(await place(), section, `${name}, the same section again`);
  } catch (error) {
    console.error(name, JSON.stringify(await trace.evaluate((stop) => stop())));
    throw error;
  }
  await trace.evaluate((stop) => {
    stop();
  });
  await trace.dispose();
  await page.evaluate(() => Object.assign(window, { sameDocument: true }));
  await leaveBy("Privacy");
  await page.goBack();
  await home.waitFor();
  await page.waitForTimeout(900);
  near(await place(), section, `${name}, back to a section`);
  await page.goBack();
  await page.waitForTimeout(900);
  near(await place(), 200, `${name}, back from a section`);
  assert.ok(await page.evaluate(() => "sameDocument" in window));

  // Each history entry keeps what Next.js needs to draw its page. That name is
  // private to Next.js, so an update can change it.
  assert.ok(
    await page.evaluate(() => history.state?.__NA),
    "Next.js moved it.",
  );

  // Forward keeps the other page's place, and a page opened from a link starts
  // at its top.
  await leaveBy("Privacy");
  await page.waitForTimeout(700);
  assert.equal(await place(), 0);
  await scrollTop(700);
  await page.waitForTimeout(400);
  await page.goBack();
  await home.waitFor();
  await page.goForward();
  await page.waitForURL(`${app.origin}/privacy`);
  await page.waitForTimeout(900);
  near(await place(), 700, `${name}, forward`);

  // Sign-in has its own history listener and opens outside the public layout.
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await scrollTop(2500);
  const menu = page.getByRole("button", { name: "Menu" });
  if (await menu.isVisible()) await menu.click();
  await page
    .getByRole("banner")
    .getByRole("link", { name: "Sign in", exact: true })
    .click();
  await page.waitForURL(`${app.origin}/sign-in`);
  await page.getByRole("heading", { name: "Sign in to Lux" }).waitFor();
  await page.goBack();
  await home.waitFor();
  await page.waitForFunction(() => Math.abs(scrollY - 2500) < 4);
  near(await place(), 2500, `${name}, back from sign-in`);

  // A link followed while Back is still loading opens its page at the top.
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await page.waitForTimeout(400);
  await scrollTop(1e6);
  await page.waitForTimeout(200);
  await leaveBy("Privacy");
  // After a reload the browser has only this page, so Back has to load.
  await page.reload();
  await page.waitForTimeout(700);
  await page.route(/_rsc/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 700));
    await route.continue().catch(() => {});
  });
  await page.evaluate(() => history.back());
  await page.waitForTimeout(150);
  await follow("Terms");
  await page.waitForURL(`${app.origin}/terms`);
  await page.waitForTimeout(1200);
  near(await place(), 0, `${name}, a link followed during Back`);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  assert.deepEqual(errors, []);
  await context.close();
  checks.push(`${name}: Back and Forward keep the visitor's place`);
}

// Safari allows 100 history changes in ten seconds. After that the next link
// can't open its page. CI has no Safari, so this counts the changes.
async function quickClicks(name: string, engine = browser) {
  const { context, page, errors } = await open("privacy", desktop, engine);
  await page.addInitScript(() => {
    const seen = window as { changes?: number };
    seen.changes = 0;
    for (const change of ["pushState", "replaceState"] as const) {
      const original = history[change];
      history[change] = function (...args) {
        seen.changes!++;
        return original.apply(this, args);
      };
    }
  });
  await page.goto(`${app.origin}/`);
  await page.waitForTimeout(600);
  const changes = await page.evaluate(async () => {
    const seen = window as { changes?: number };
    const before = seen.changes!;
    const links = ['main a[href="#console"]', '.bar a[href="#top"]'].map(
      (link) => document.querySelector<HTMLElement>(link)!,
    );
    for (let click = 0; click < 12; click++) {
      links[click % 2]!.click();
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return seen.changes! - before;
  });
  assert.ok(changes <= 60, `${name}: ${changes} history changes in 5 seconds.`);
  await page
    .getByRole("contentinfo")
    .getByRole("link", { name: "Privacy" })
    .click();
  await page.waitForURL(`${app.origin}/privacy`);
  await page.getByRole("heading", { level: 1 }).waitFor();
  assert.deepEqual(errors, []);
  await context.close();
  checks.push(`${name}: quick clicks leave room for the next link`);
}

// A self-hosted server can be on plain http, where browsers leave out some
// features. The pages open there, and also when keeping the place fails.
async function plainHttp() {
  const host = await namedHost();
  const { context, page, errors } = await open("", { proxy: host.proxy });
  await page.addInitScript(() => {
    performance.getEntriesByType = () => undefined as never;
    const replace = history.replaceState;
    history.replaceState = function (state, ...rest) {
      if (state && "top" in state) throw new Error("Too many changes");
      return replace.call(this, state, ...rest);
    };
  });
  for (const origin of [
    app.origin,
    app.origin.replace("localhost", "lux.test"),
  ])
    for (const path of ["", "privacy", "guides/test-mcp-server"]) {
      await page.goto(`${origin}/${path}`);
      assert.equal(
        await page.evaluate(() => isSecureContext),
        origin === app.origin,
      );
      await page.evaluate(() => scrollTo({ top: 900, behavior: "instant" }));
      await page.waitForTimeout(400);
      await page
        .getByRole("contentinfo")
        .getByRole("link", { name: "Terms" })
        .click();
      await page.waitForURL(`${origin}/terms`);
      await page.goBack();
      await page.waitForURL(`${origin}/${path}`);
      await page.getByRole("heading", { level: 1 }).waitFor();
      await page.waitForTimeout(300);
      assert.equal(await page.getByText("Could not load this view").count(), 0);
    }
  assert.deepEqual(errors, []);
  await context.close();
  host.close();
  checks.push("Pages open on plain http, and when a place can't be kept");
}

// Until the fonts arrive, stand-ins of the same width hold their place, so the
// bar and the parts of the page don't move when they do.
async function lateFonts() {
  for (const path of ["", "guides/test-mcp-server"]) {
    // A page that was open before would leave the fonts in the cache.
    const context = await browser.newContext(desktop);
    const page = await context.newPage();
    let send = () => {};
    const wait = new Promise<void>((resolve) => (send = resolve));
    let held = 0;
    await page.route(/\.woff2/, async (route) => {
      held++;
      await wait;
      await route.continue();
    });
    await page.goto(`${app.origin}/${path}`, { waitUntil: "commit" });
    await page.locator("footer").waitFor();
    await page.waitForTimeout(700);
    const places = () =>
      page.evaluate(() =>
        [
          ...document.querySelectorAll(".bar-box a, h1, main section, footer"),
        ].flatMap((part) => {
          const { x, y, width } = part.getBoundingClientRect();
          return part.matches(".bar-box a") ? [x, width] : [y];
        }),
      );
    const early = await places();
    assert.ok(held > 0, "The fonts were not held back.");
    send();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.waitForTimeout(500);
    const late = await places();
    assert.equal(late.length, early.length);
    late.forEach((place, at) =>
      assert.ok(
        Math.abs(place - early[at]!) <= 2,
        `/${path} moved from ${early[at]} to ${place} when the fonts arrived.`,
      ),
    );
    await context.close();
  }
  checks.push("Nothing moves when the fonts arrive late");
}

// "/" is the dashboard for someone who is signed in, so the other public pages
// offer that, and no links to the homepage. The page itself is the same.
async function signedIn(name: string, options: BrowserContextOptions) {
  const context = await browser.newContext(options);
  await context.addCookies([
    { name: "__client_uat", value: "1766600000", url: app.origin },
  ]);
  const page = await context.newPage();
  await page.route(`${app.origin}/`, (route) =>
    route.fulfill({ contentType: "text/html", body: "<h1>Dashboard</h1>" }),
  );
  // What the bar shows at each paint, from the first one.
  await page.addInitScript(() => {
    const seen = new Set<string>();
    Object.assign(window, { seen });
    const look = () => {
      const bar = document.querySelector(".bar-box");
      if (bar && document.readyState !== "loading")
        seen.add(
          [...bar.querySelectorAll("a")]
            .filter((link) => link.getClientRects().length)
            .map((link) => {
              const { x, width } = link.getBoundingClientRect();
              return `${link.textContent} ${Math.round(x)} ${Math.round(width)}`;
            })
            .join("; "),
        );
      requestAnimationFrame(look);
    };
    look();
  });
  await page.goto(`${app.origin}/guides/test-mcp-server`);
  await page.waitForTimeout(600);
  const seen = await page.evaluate(() => [
    ...((window as any).seen as Set<string>),
  ]);
  for (const bar of seen)
    assert.match(
      bar,
      name === "phone"
        ? /^Lux \d+ \d+; Dashboard \d+ \d+$/
        : /^Lux \d+ \d+; Docs \d+ \d+; Blog \d+ \d+;  \d+ \d+; Dashboard \d+ \d+$/,
      "Another link flashed.",
    );
  // The first text is in a stand-in for the font, up to a pixel wider.
  const places = seen.map((bar) => bar.match(/\d+/g)!.map(Number));
  for (const place of places)
    place.forEach((x, at) =>
      assert.ok(Math.abs(x - places[0]![at]!) <= 2, seen.join("\n")),
    );
  const home = await page
    .locator("footer a:visible")
    .evaluateAll((links) =>
      links
        .map((link) => link.getAttribute("href")!)
        .filter((href) => href.startsWith("/#") || href === "/sign-in"),
    );
  assert.deepEqual(home, []);
  await page.evaluate(() => scrollTo({ top: 900, behavior: "instant" }));
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${output}/signed in ${name}.png` });
  // The dashboard is another app, so it loads as a new page.
  await page.getByRole("link", { name: "Lux home" }).click();
  await page.getByRole("heading", { name: "Dashboard" }).waitFor();
  // The old public address still opens the homepage for a member.
  await page.goto(`${app.origin}/home`);
  const product = page.getByRole("region", { name: "Product" });
  await product.waitFor();
  await page
    .getByRole("link", { name: "Dashboard", exact: true })
    .first()
    .waitFor();
  await page
    .getByRole("link", { name: "Refuse API keys of removed users" })
    .click();
  await page.waitForURL((url) => url.hash === "#console");
  assert.equal(new URL(page.url()).pathname, "/home");
  await product
    .getByRole("heading", {
      level: 3,
      name: "Refuse API keys of removed users",
    })
    .filter({ visible: true })
    .waitFor();
  await context.close();
  checks.push(`${name}: someone who is signed in gets one Dashboard button`);
}

// The bar and the footer have the homepage's edges on every page, the text is one
// column in the middle, and a short page still ends at the bottom of the window.
async function layout() {
  const { context, page } = await open("");
  for (const [width, height] of [
    [390, 844],
    [820, 1180],
    [1100, 800],
    [1512, 860],
    [1920, 1080],
  ]) {
    await page.setViewportSize({ width: width!, height: height! });
    const edges = async (path: string) => {
      await page.goto(`${app.origin}/${path}`);
      await page.locator("main h1").waitFor();
      return page.evaluate(() => {
        const box = (part: string | Element) =>
          (typeof part === "string"
            ? document.querySelector(part)!
            : part
          ).getBoundingClientRect();
        const text = (part: Element) => {
          const range = document.createRange();
          range.selectNodeContents(part);
          return Math.round(range.getBoundingClientRect().left);
        };
        const column = document.querySelector("main .reading-column");
        const footer = document.querySelector(".footer");
        return {
          logo: box(".bar-logo").left,
          bar: [box(".bar-box").left, box(".bar-box").right].map(Math.round),
          footer: footer && [
            Math.round(box(".footer-brand").left),
            Math.round(box(".footer-columns").right),
          ],
          end: footer && Math.round(box(footer).bottom + scrollY),
          page: document.documentElement.scrollHeight,
          starts: column && [
            ...new Set(
              [...column.querySelectorAll("h1, h2, article p")]
                .filter((part) => !part.closest("nav, li"))
                .map(text),
            ),
          ],
          title: Math.round(text(document.querySelector("main h1")!)),
          middle: column && box(column).left + box(column).width / 2,
        };
      });
    };
    const home = await edges("");
    for (const path of [
      "support",
      "privacy",
      "terms",
      "blog",
      "blog/bugs-lux-found",
      "no/such/page",
      "guides/test-mcp-server",
    ]) {
      const what = `/${path} at ${width} px`;
      const found = await edges(path);
      assert.deepEqual(found.bar, home.bar, what);
      assert.deepEqual(found.footer, home.footer, what);
      assert.equal(found.end, found.page, `${what}: the footer ends the page`);
      assert.ok(found.page >= height!, what);
      if (path === "blog")
        assert.ok(Math.abs(found.title - home.logo) < 1, what);
      if (path === "blog" || path.startsWith("guides")) continue;
      const [first, ...others] = found.starts!;
      assert.ok(
        others.every((left) => Math.abs(left - first!) <= 1),
        `${what}: text starts at ${found.starts!.join(", ")}`,
      );
      assert.ok(Math.abs(found.middle! - width! / 2) < 1, what);
    }
    const account = await edges("sign-in");
    assert.ok(
      Math.abs(account.logo - home.logo) < 1,
      `The logo over the form at ${width} px`,
    );
  }
  await context.close();
  checks.push("Every page has the homepage's edges and one column of text");
}

// The old address serves the public homepage but only "/" is advertised.
async function skipLink() {
  const { context, page } = await open("");
  for (const path of ["", ...paths, ...textPages, "no/such/page"]) {
    await page.goto(`${app.origin}/${path}`);
    await page.waitForLoadState("networkidle");
    await page.keyboard.press(TAB);
    const link = page.getByRole("link", { name: "Skip to content" });
    assert.ok(
      await link.evaluate((link) => {
        const box = link.getBoundingClientRect();
        return (
          link === document.activeElement &&
          box.top >= 0 &&
          box.left >= 0 &&
          link.contains(
            document.elementFromPoint(
              box.left + box.width / 2,
              box.top + box.height / 2,
            ),
          )
        );
      }),
      `/${path}: the first Tab shows the skip link`,
    );
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () => document.activeElement?.id === "content",
      undefined,
      { timeout: 5000 },
    );
  }
  await context.close();
  checks.push("The skip link appears on focus and leads to the page's title");
}
async function oneAddress() {
  const home = await fetch(`${app.origin}/home`, { redirect: "manual" });
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.ok(html.includes('id="product"'));
  const canonical = /rel="canonical" href="([^"]+)"/.exec(html)?.[1];
  assert.ok(canonical);
  assert.equal(new URL(canonical, app.origin).pathname, "/");
  assert.doesNotMatch(await read("/sitemap.xml"), /\/home<\/loc>/);
  for (const path of ["", ...paths, ...textPages])
    assert.doesNotMatch(await read(`/${path}`), /href="\/home["#]/, path);
  checks.push("Both addresses serve the homepage and only / is advertised");
}

// Someone who enlarges the text of their browser still reaches the menu, which has "Sign in".
async function largeText() {
  const { context, page, errors } = await open("", phone);
  const session = await context.newCDPSession(page);
  const bar = page.getByRole("banner");
  const menu = bar.getByRole("button", { name: "Menu", exact: true });
  for (const [width, standard] of [
    [320, 16],
    [320, 20],
    [390, 24],
    [390, 32],
    [320, 32],
  ] as const) {
    await session.send("Page.setFontSizes", { fontSizes: { standard } });
    await page.setViewportSize({ width, height: 640 });
    for (const path of ["", "blog", "support", "sign-in"]) {
      const what = `/${path} at ${width}px with ${standard}px text`;
      await page.goto(`${app.origin}/${path}`);
      await page.waitForFunction(() => "next" in window);
      const shown = await bar.locator("nav a, nav button").evaluateAll((all) =>
        all.flatMap((part) => {
          const { left, right, width } = part.getBoundingClientRect();
          const name = part.getAttribute("aria-label") ?? part.textContent;
          return width
            ? [{ name, inside: left >= 0 && right <= innerWidth }]
            : [];
        }),
      );
      assert.equal(shown.length, 3, what);
      for (const { name, inside } of shown)
        assert.ok(inside, `${name} runs off ${what}.`);
      assert.equal(
        await bar.locator(".wordmark").isVisible(),
        standard === 16,
        what,
      );
      if (path && path !== "sign-in")
        assert.equal(await sideways(page), 0, what);
      await menu.click();
      const signIn = bar
        .locator(".bar-list")
        .getByRole("link", { name: "Sign in", exact: true });
      await signIn.scrollIntoViewIfNeeded();
      const box = (await signIn.boundingBox())!;
      assert.ok(box.y >= 0 && box.y + box.height <= 640, `The menu of ${what}`);
      assert.ok(
        box.x >= 0 && box.x + box.width <= width,
        `The menu of ${what}`,
      );
      await menu.click();
    }
  }
  assert.deepEqual(errors, []);
  await context.close();
  checks.push("With large text the bar and its menu stay on the screen");
}

const phone =
  engine === "chrome" ? { ...phoneMode, isMobile: false } : phoneMode;
try {
  const results = await Promise.allSettled([
    agentsAndSearch(),
    previews(),
    limits(),
    layout(),
    skipLink(),
    blog(),
    ...(engine === "chrome" ? [largeText()] : []),
    logLine(),
    pushes(),
    copying(),
    oneSite("phone", phone),
    oneSite("desktop", desktop),
    signedIn("phone", phone),
    signedIn("desktop", desktop),
    oneAddress(),
    plainHttp(),
    lateFonts(),
    quickClicks(engine),
    ...(otherBrowser ? [quickClicks("Firefox", otherBrowser)] : []),
    goingBack("phone", phone),
    goingBack("desktop", desktop),
  ]);
  // On their own, so other work doesn't hold up what plays and fades.
  results.push(
    ...(await Promise.allSettled([
      replays(),
      playing("phone", phone),
      playing("desktop", desktop),
      postPage("phone", phone),
      postPage("desktop", desktop),
    ])),
  );
  // On their own, so other work doesn't change how far a scroll has come.
  if (otherBrowser)
    results.push(
      ...(await Promise.allSettled([
        goingBack("phone in Firefox", phone, otherBrowser),
        goingBack("desktop in Firefox", desktop, otherBrowser),
      ])),
    );
  // The pages are dark whatever the visitor prefers.
  for (const colorScheme of ["light", "dark"] as const)
    results.push(
      ...(await Promise.allSettled([
        looks(`phone ${colorScheme}`, { ...phone, colorScheme }),
        looks(`desktop ${colorScheme}`, { ...desktop, colorScheme }),
      ])),
    );
  const failed = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  await writeFile(
    `${output}/result.json`,
    JSON.stringify({ checks, failed: failed.map(String) }, null, 2),
  );
  for (const check of checks) console.log(`Passed: ${check}`);
  if (failed.length) throw new AggregateError(failed, "Some checks failed");
} finally {
  await Promise.all([browser.close(), otherBrowser?.close()]);
  app.close();
}
