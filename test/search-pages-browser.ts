// Failures: a page's Markdown and the page disagree; a post is missing from the
// list or the feed; an old address is lost; agents can't read a page at its address
// plus ".md" or find it in llms.txt; search engines can't find it in the
// sitemap; a page lacks its own address, description, or link preview picture; a
// replay shows the wrong step, plays beside another one or when motion is
// reduced, forgets a pause, or takes the keys and swipes of the page; a picture is missing; the log-line demo disagrees with the server's rule; the push demo or
// the guide promises limits the product doesn't have; Copy says it worked when
// it didn't; Back leads to the wrong page; the top bar moves, reloads or loses its links between the homepage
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
import { releaseCases, testMatrix, testParts } from "../scripts/test-cases.mjs";
import { longDay, readingMinutes, readPost } from "../app/blog.ts";
import { desktop, engine, namedHost, outputFor, TAB } from "./site-browser.ts";
import { deploymentRuleSchema } from "../src/deployment-inputs.ts";
import { PREVIEW_CHECKS_PER_PULL } from "../src/preview-checks.ts";
import {
  app,
  browser,
  facts,
  file,
  open,
  paths,
  phone,
  textPages,
  walk,
} from "./site-pages.ts";
import { checkPhoneHeader } from "./homepage-layout.ts";
import { checkPage } from "./typeface-audit.ts";

const output = outputFor("search-pages");
await mkdir(output, { recursive: true });
// Firefox scrolls and keeps its history in its own way, so a run in Chrome tries it too. scripts/test-suite.mjs
// downloads it for a file that imports it itself.
const parts = testParts("test/search-pages-browser.ts");
const otherBrowser =
  engine === "chrome" && parts.has("firefox")
    ? await firefox.launch({ firefoxUserPrefs: { "webgl.disabled": true } })
    : undefined;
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
const checks: string[] = [];
const read = async (path: string) => (await fetch(app.origin + path)).text();

async function agentsAndSearch() {
  const [llms, sitemap] = await Promise.all([
    read("/llms.txt"),
    read("/sitemap.xml"),
  ]);
  assert.match(
    llms,
    /^- \[Guides\]\(https?:\/\/[^/]+\/guides\.md\): how to find bugs with Lux and keep them fixed$/m,
  );
  assert.ok(llms.includes("Lux decides where to look"));
  assert.ok(llms.includes("https://docs.luxagent.dev/llms.txt"));
  assert.ok(
    llms.includes("Pay for scheduled runs with Lux credits or your own key."),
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
    // How it looks and fades is in test/site-details-browser.ts.
    await heading.hover();
    await link.click();
    await page.waitForURL(`**/${REPLAYS}#${ids[1]}`);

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
  const signup = page.getByRole("link", { name: "Create one", exact: true });
  assert.ok(await signup.isVisible());
  assert.equal(await signup.getAttribute("href"), "/sign-up");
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
    const legal = path === "privacy" || path === "terms";
    const report = await checkPage(
      page,
      legal ? { ...policy, colorSchemes: [options.colorScheme!] } : policy,
    );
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

// Back and Forward lead to the right page, also in the middle of a scroll or a page change. The exact
// place on it is in test/site-details-browser.ts.
async function backAndForward(
  name: string,
  options: BrowserContextOptions,
  engine = browser,
) {
  const { context, page, errors } = await open("", options, engine);
  const scrollTop = (top: number) =>
    page.evaluate((top) => scrollTo({ top, behavior: "instant" }), top);
  // Playwright's own click would scroll to the link first. A page that is still
  // loading may not have the link yet.
  const follow = (link: string) =>
    page.waitForFunction((link) => {
      const links = [...document.querySelectorAll("a")];
      const found = links.findLast((a) => a.textContent.trim() === link);
      found?.click();
      return !!found;
    }, link);
  const toSection = async () => {
    // Exercise Next's history handlers here. site-details-browser.ts also
    // presses a section link before the first render.
    await page.waitForFunction(() => Object.hasOwn(history, "pushState"));
    await page.evaluate(() =>
      document.querySelector<HTMLElement>('main a[href="#console"]')!.click(),
    );
  };
  const home = page.getByRole("region", { name: "Product" });
  const back = async (address = "/") => {
    await page.goBack();
    await page.waitForURL(app.origin + address);
    await home.waitFor();
  };
  const arrives = async (path: string) => {
    await page.waitForURL(`${app.origin}/${path}`);
    // The homepage is gone, and the page that came has its title.
    await home.waitFor({ state: "detached" });
    await page.getByRole("heading", { level: 1 }).waitFor();
  };

  for (const [link, start] of releaseCases(
    ["Support", "Privacy", "Terms", "Blog"],
    ["end", "still scrolling"],
  )) {
    await page.goto(`${app.origin}/`);
    await home.waitFor();
    if (start === "end") await scrollTop(1e6);
    else await toSection();
    await page.waitForTimeout(start === "end" ? 400 : 250);
    await follow(link);
    await arrives(link.toLowerCase());
    await back(start === "end" ? "/" : "/#console");
  }

  // Someone scrolls on while the next page is still on its way.
  let arrive!: () => void;
  let held = false;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  await page.route(/\/support\?_rsc=/, async (route) => {
    held = true;
    await arrived;
    await route.continue();
  });
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  // Before Next takes over, the link opens a document and bypasses the
  // request held above. This case needs a client navigation.
  await page.waitForFunction(() => history.state !== null);
  await follow("Support");
  await page.waitForTimeout(700);
  assert.equal(new URL(page.url()).pathname, "/");
  assert.ok(held, `${name}: the Support request was not held`);
  await scrollTop(1100);
  arrive();
  await arrives("support");
  await back();
  await page.unroute(/\/support\?_rsc=/);

  // A link to a section is a step of its own, and Back from it doesn't reload.
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await page.waitForTimeout(400);
  await toSection();
  await page.waitForURL(`${app.origin}/#console`);
  await page.evaluate(() => Object.assign(window, { sameDocument: true }));
  await follow("Privacy");
  await arrives("privacy");
  await back("/#console");
  await back();
  assert.ok(await page.evaluate(() => "sameDocument" in window));
  await page.goForward();
  await page.waitForURL(`${app.origin}/#console`);
  await home.waitFor();
  await back();
  assert.ok(await page.evaluate(() => "sameDocument" in window));

  await follow("Privacy");
  await arrives("privacy");
  await back();
  await page.goForward();
  await arrives("privacy");

  // Sign-in has its own history listener and opens outside the public layout.
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  const menu = page.getByRole("button", { name: "Menu" });
  if (await menu.isVisible()) await menu.click();
  await page
    .getByRole("banner")
    .getByRole("link", { name: "Sign in", exact: true })
    .click();
  await page.waitForURL(`${app.origin}/sign-in`);
  await page.getByRole("heading", { name: "Sign in to Lux" }).waitFor();
  await back();

  // A link followed while Back is still loading opens its own page.
  await follow("Privacy");
  await arrives("privacy");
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
  assert.equal(new URL(page.url()).pathname, "/terms");
  await page.unrouteAll({ behavior: "ignoreErrors" });
  assert.deepEqual(errors, []);
  await context.close();
  checks.push(`${name}: Back and Forward lead to the right page`);
}

// Going from the homepage to a post and back must feel like one site.
async function oneSite(name: string, options: BrowserContextOptions) {
  const { moved } = await walk(options);
  // Where only the footer moved, test/site-details-browser.ts tells.
  const shift = moved
    .filter(({ footer }) => !footer)
    .reduce((sum, { value }) => sum + value, 0);
  assert.ok(
    shift < 0.01,
    `The page jumped by ${shift}: ${JSON.stringify(moved)}`,
  );
  checks.push(`${name}: the top bar stays in place from page to page`);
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

// Public links still work on plain HTTP and in browsers without the Navigation API.
async function plainHttp() {
  const host = await namedHost();
  const { context, page, errors } = await open("", { proxy: host.proxy });
  await page.addInitScript(() => {
    Object.defineProperty(window, "navigation", { value: undefined });
    performance.getEntriesByType = () => undefined as never;
    // Keep the Terms round trip working even if Safari refuses the write.
    const replace = history.replaceState;
    history.replaceState = function (state, ...rest) {
      if (state && "top" in state && !("canSave" in window))
        throw new Error("Too many changes");
      return replace.call(this, state, ...rest);
    };
    addEventListener(
      "scrollend",
      (event) => event.stopImmediatePropagation(),
      true,
    );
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
      await (
        path === "privacy"
          ? page.getByRole("navigation", { name: "Legal", exact: true })
          : page.getByRole("contentinfo")
      )
        .getByRole("link", { name: "Terms" })
        .click();
      await page.waitForURL(`${origin}/terms`);
      await page.goBack();
      await page.waitForURL(`${origin}/${path}`);
      await page.getByRole("heading", { level: 1 }).waitFor();
      await page.waitForTimeout(300);
      assert.equal(await page.getByText("Could not load this view").count(), 0);
      if (!path) {
        const home = page.getByRole("region", { name: "Product" });
        await home.waitFor();
        const end = await page.evaluate(async () => {
          Object.assign(window, { canSave: true });
          scrollTo({ top: 1e6, behavior: "instant" });
          // Let the jump settle. Playwright's click can scroll the link
          // into view between measuring the position and leaving.
          await new Promise(requestAnimationFrame);
          await new Promise(requestAnimationFrame);
          const top = scrollY;
          document
            .querySelector<HTMLAnchorElement>('footer a[href="/support"]')!
            .click();
          return top;
        });
        await page.waitForURL(`${origin}/support`);
        await page.goBack();
        await page.waitForURL(`${origin}/`);
        await home.waitFor();
        await page.waitForTimeout(300);
        const back = await page.evaluate(() => scrollY);
        assert.ok(
          end > 900 && Math.abs(back - end) < 4,
          `${origin}: Back without the Navigation API returned to ${back} instead of ${end}`,
        );
        const start = await page.evaluate(() => {
          document
            .querySelector<HTMLAnchorElement>('main a[href="#console"]')!
            .click();
          return scrollY;
        });
        assert.ok(
          Math.abs(start - end) < 4,
          "A settled section link should glide.",
        );
        await page.waitForFunction((start) => scrollY < start, start);
      }
    }
  assert.deepEqual(errors, []);
  await context.close();
  host.close();
  checks.push("Pages open on plain HTTP and without the Navigation API");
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
    // Start the measurement with a font request in flight.
    await Promise.all([
      page.waitForRequest(/\.woff2/),
      page.goto(`${app.origin}/${path}`, { waitUntil: "commit" }),
    ]);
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
    assert.ok(held > 0, `/${path}: The fonts were not held back.`);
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
        ? /^Lux \d+ \d+$/
        : /^Lux \d+ \d+; Docs \d+ \d+; Blog \d+ \d+;  \d+ \d+; Dashboard \d+ \d+$/,
      "Another link flashed.",
    );
  if (name === "phone") {
    const bar = page.getByRole("banner");
    await bar.getByRole("button", { name: "Menu" }).tap();
    const dashboard = bar.getByRole("link", { name: "Dashboard" });
    await dashboard.waitFor();
    assert.equal(await dashboard.count(), 1);
    assert.equal(
      await bar.getByRole("link", { name: /Sign in|Get started/ }).count(),
      0,
    );
    await page.keyboard.press("Escape");
    await dashboard.waitFor({ state: "hidden" });
  }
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
  await openReview(page, name);
  // The link works as soon as the server sends it, before React takes over.
  let send = () => {};
  const scripts = new Promise<void>((resolve) => (send = resolve));
  let held = 0;
  await page.route("**/_next/static/**/*.js*", async (route) => {
    held++;
    await scripts;
    await route.continue();
  });
  await page.goto(`${app.origin}/home`, { waitUntil: "commit" });
  await openReview(page, name, () => {
    send();
    assert.ok(held > 0, "No page scripts were held back.");
  });
  if (name === "phone") {
    await page.setViewportSize({ width: 320, height: 844 });
    await page.goto(`${app.origin}/privacy`);
    await page.getByRole("button", { name: "Open navigation" }).click();
    const menu = page.getByRole("dialog");
    assert.equal(
      await menu.getByRole("link", { name: /Sign in|Get started/ }).count(),
      0,
    );
    await menu.getByRole("link", { name: "Dashboard" }).click();
    await page.getByRole("heading", { name: "Dashboard" }).waitFor();
  }
  await context.close();
  checks.push(`${name}: someone who is signed in gets one Dashboard button`);
}

// On a slow device the click arrives while React is still starting.
async function slowReview() {
  const { page, context, errors } = await open("home", desktop);
  const slow = await context.newCDPSession(page);
  await slow.send("Emulation.setCPUThrottlingRate", { rate: 20 });
  await page.reload();
  await page
    .getByRole("link", { name: "Refuse API keys of removed users" })
    .click();
  await slow.detach();
  await shownReview(page).waitFor();
  assert.deepEqual(errors, []);
  await context.close();
  checks.push("A link opens its finding when the page is slow to start");
}

const shownReview = (page: Page) =>
  page
    .getByRole("region", { name: "Product" })
    .getByRole("heading", {
      level: 3,
      name: "Refuse API keys of removed users",
    })
    .filter({ visible: true });

async function openReview(page: Page, name: string, sendScripts?: () => void) {
  const product = page.getByRole("region", { name: "Product" });
  await product.waitFor();
  await page.locator("html[data-signed-in]").waitFor();
  const bar = page.getByRole("banner");
  const dashboard = bar.getByRole("link", { name: "Dashboard", exact: true });
  if (name === "phone") {
    assert.equal(await dashboard.count(), 0);
    const menu = bar.getByRole("button", { name: "Menu" });
    await menu.waitFor();
    // Before React starts the menu is inert, but its member link is already there.
    await bar
      .locator(".bar-list")
      .getByRole("link", {
        name: "Dashboard",
        exact: true,
        includeHidden: true,
      })
      .waitFor({ state: "attached" });
    if (!sendScripts) await menu.tap();
  }
  if (name !== "phone" || !sendScripts) await dashboard.waitFor();
  assert.equal(
    await bar.getByRole("link", { name: /Sign in|Get started/ }).count(),
    0,
  );
  if (name === "phone" && !sendScripts) {
    await page.keyboard.press("Escape");
    await dashboard.waitFor({ state: "hidden" });
  }
  await page
    .getByRole("link", { name: "Refuse API keys of removed users" })
    .click();
  sendScripts?.();
  await page.waitForURL((url) => url.hash === "#console");
  assert.equal(new URL(page.url()).pathname, "/home");
  await shownReview(page).waitFor();
}

async function legalTheme() {
  const { page, context, errors } = await open("privacy", {
    ...desktop,
    colorScheme: "dark",
  });
  try {
    const check = async (path: string, choice: "Dark" | "Light") => {
      await page.getByRole("button", { name: choice, pressed: true }).waitFor();
      assert.equal(page.url(), `${app.origin}/${path}`);
      const light = choice === "Light";
      const paper = light ? "rgb(255, 255, 255)" : "rgb(10, 10, 10)";
      for (const selector of ["html", "body", ".landing", ".legal"])
        assert.equal(
          await page
            .locator(selector)
            .evaluate((node) => getComputedStyle(node).backgroundColor),
          paper,
          selector,
        );
      assert.equal(
        await page.locator('meta[name="theme-color"]').getAttribute("content"),
        light ? "#ffffff" : "#0a0a0a",
      );
    };
    await page.getByRole("button", { name: "Dark" }).click();
    await check("privacy", "Dark");
    await page
      .getByRole("navigation", { name: "Legal", exact: true })
      .getByRole("link", { name: "Terms" })
      .click();
    await page.getByRole("heading", { name: "Beta terms" }).waitFor();
    await page.getByRole("button", { name: "Light" }).click();
    await check("terms", "Light");
    await page.goBack();
    await page.getByRole("heading", { name: "Privacy", exact: true }).waitFor();
    await check("privacy", "Light");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
  checks.push(
    "Back keeps the latest theme on Privacy and Terms without changing either address",
  );
}

async function legalLinks() {
  const addresses = {
    privacy: {
      "account-and-payment-data": "Account and payments",
      "test-data-and-evidence": "Projects and runs",
      github: "GitHub",
      "service-providers": "Who receives information",
      "credentials-and-access": "Security and access",
      "lux-support": "Lux support",
      "retention-and-requests": "How long we keep information",
    },
    terms: {
      "authorized-targets-only": "Authorized targets only",
      "github-repositories": "GitHub repositories",
      "your-test-scope": "Your test scope",
      "results-need-review": "Results need review",
      "payments-and-limits": "Payments and limits",
      "beta-availability": "Beta availability",
      "account-use": "Account use",
    },
  };
  for (const width of [320, 390, 1440]) {
    const { page, context, errors } = await open("privacy", {
      viewport: { width, height: 844 },
      reducedMotion: "reduce",
    });
    try {
      if (width < 1024) {
        await page.getByRole("button", { name: "Open navigation" }).click();
        const menu = page.getByRole("dialog");
        for (const [name, href] of [
          ["Lux home", "/"],
          ["Sign in", "/sign-in"],
        ] as const)
          assert.equal(
            await menu.getByRole("link", { name }).getAttribute("href"),
            href,
          );
        assert.equal(
          await menu.getByRole("link", { name: "Dashboard" }).count(),
          0,
        );
        assert.equal(
          await menu.getByRole("link", { name: "Get started" }).count(),
          width < 375 ? 1 : 0,
        );
        await page.keyboard.press("Escape");
        assert.equal(
          await page.getByRole("link", { name: "Get started" }).count(),
          width < 375 ? 0 : 1,
        );
      }
      const showOutline = async () => {
        if (width < 1280)
          await page.getByRole("button", { name: "On this page" }).click();
      };
      for (const [path, sections] of Object.entries(addresses)) {
        for (const [id, title] of Object.entries(sections)) {
          await page.goto(`${app.origin}/${path}#${id}`);
          const heading = page.getByRole("heading", {
            name: title,
            exact: true,
          });
          await heading.waitFor();
          assert.equal(
            await heading.evaluate(
              (el, id) => el.closest("section")?.id === id || el.id === id,
              id,
            ),
            true,
            id,
          );
          assert.ok(
            await heading.evaluate((el) => {
              const box = el.getBoundingClientRect();
              return (
                box.top >=
                  document
                    .querySelector(".legal header")!
                    .getBoundingClientRect().bottom && box.bottom <= innerHeight
              );
            }),
            `${width} ${id}`,
          );
        }
        assert.equal(await sideways(page), 0);
        await showOutline();
        const outline = page.getByRole("navigation", { name: "On this page" });
        await outline.getByRole("link").first().click();
        assert.equal(await page.getByRole("dialog").count(), 0);
        assert.equal(
          new URL(page.url()).hash,
          "#" + (await page.locator("main h2").first().getAttribute("id")),
        );
        await showOutline();
        const last = outline.getByRole("link").last();
        const hash = await last.getAttribute("href");
        await last.click();
        assert.equal(new URL(page.url()).hash, hash);
        await showOutline();
        const marked = outline.locator(
          `a[href="${hash}"][aria-current="location"]`,
        );
        await marked.waitFor();
        if (width < 1280) await page.keyboard.press("Escape");
        else {
          const scroll = async (to: "top" | "bottom") => {
            const { before, expected, actual } = await page.evaluate((to) => {
              const before = scrollY;
              const expected =
                to === "top"
                  ? 0
                  : document.documentElement.scrollHeight - innerHeight;
              scrollTo({ top: expected, behavior: "instant" });
              return { before, expected, actual: scrollY };
            }, to);
            assert.ok(
              actual !== before && actual === expected,
              `${path}: scrolling from ${before} px to the ${to} reached ${actual} px, expected ${expected} px`,
            );
          };
          await scroll("top");
          await marked.waitFor({ state: "hidden" });
          await scroll("bottom");
          await marked.waitFor();
        }
      }
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
  checks.push(
    "Legal headings keep their old addresses and clear the bar on phones and desktops",
  );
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
          legal: document.querySelector(".legal") && {
            left: box(".legal header").left,
            right: box(".legal header").right,
            side: box(".legal aside").width,
            outline: box(".legal aside:last-child").width,
            end: Math.round(box(".legal").bottom + scrollY),
          },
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
      if (path === "privacy" || path === "terms") {
        const frame = found.legal!;
        assert.equal(frame.left, frame.side, what);
        assert.equal(frame.right, width! - frame.outline, what);
        assert.equal(frame.side > 0, width! >= 1024, what);
        assert.equal(frame.outline > 0, width! >= 1280, what);
        assert.equal(frame.end, found.page, what);
        assert.ok(found.page >= height!, what);
        assert.ok(
          Math.abs(found.middle! - (frame.left + frame.right) / 2) < 1,
          what,
        );
        assert.deepEqual(found.starts, [found.title], what);
        continue;
      }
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

async function phoneHeaders() {
  const { context, page } = await open("blog", phone);
  const title = page.locator("main h1").first();
  // The bar must not add a second gap above the existing page content.
  for (const [path, top] of [
    ["blog", 104],
    ["blog/topic/product", 134],
    ["blog/bugs-lux-found", 134],
    ["support", 128],
    ["guides", 128],
    ["guides/test-mcp-server", 128],
    ["no/such/page", 128],
    ["sign-in", 112],
    ["sign-up", 112],
    ["alert-emails", 112],
  ] as const) {
    if (path !== "blog") await page.goto(`${app.origin}/${path}`);
    await title.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const before = (await title.boundingBox())!;
    assert.equal(before.y, top, `/${path} title`);
    await checkPhoneHeader(
      page,
      path === "sign-in" || path === "sign-up"
        ? "/sign-up?redirect_url=%2F"
        : "/sign-up",
    );
    assert.deepEqual(await title.boundingBox(), before, `/${path} moved`);
  }
  await context.close();
  checks.push("The phone menu opens and closes without moving the title");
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
      assert.equal(shown.length, 2, what);
      for (const { name, inside } of shown)
        assert.ok(inside, `${name} runs off ${what}.`);
      assert.equal(await bar.locator(".wordmark").isVisible(), true, what);
      if (path === "blog")
        assert.ok(
          (await page.locator("h1").boundingBox())!.y >
            (await bar.boundingBox())!.height,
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
  // The loop can leave sign-in while its script, which only signs people in, loads.
  assert.deepEqual(
    errors.filter((message) => !message.includes("failed_to_load_clerk_js")),
    [],
  );
  await context.close();
  checks.push("With large text the bar and its menu stay on the screen");
}

try {
  const results: PromiseSettledResult<void>[] = [];
  const run = async (...work: (() => Promise<void>)[]) => {
    results.push(...(await Promise.allSettled(work.map((check) => check()))));
  };
  if (parts.has("pages"))
    await run(
      agentsAndSearch,
      previews,
      limits,
      layout,
      legalTheme,
      legalLinks,
      skipLink,
      phoneHeaders,
      blog,
      ...(engine === "chrome" ? [largeText, slowReview] : []),
      logLine,
      pushes,
      copying,
      () => oneSite("phone", phone),
      () => oneSite("desktop", desktop),
      () => signedIn("phone", phone),
      () => signedIn("desktop", desktop),
      oneAddress,
      plainHttp,
      lateFonts,
      () => quickClicks(engine),
      () => backAndForward("phone", phone),
      // In a release Firefox covers the desktop.
      ...(testMatrix() === "full"
        ? [() => backAndForward("desktop", desktop)]
        : []),
    );
  // On their own, so other work doesn't hold up what plays and fades.
  if (parts.has("replays"))
    await run(
      replays,
      () => playing("phone", phone),
      () => playing("desktop", desktop),
      () => postPage("phone", phone),
      () => postPage("desktop", desktop),
    );
  // On their own, as they start another browser.
  if (otherBrowser)
    await run(
      () => quickClicks("Firefox", otherBrowser),
      ...(testMatrix() === "full"
        ? [() => backAndForward("phone in Firefox", phone, otherBrowser)]
        : []),
      () => backAndForward("desktop in Firefox", desktop, otherBrowser),
    );
  // Legal pages follow the system choice. The other pages stay dark.
  if (parts.has("looks"))
    await run(
      ...releaseCases(["phone", "desktop"], ["light", "dark"]).map(
        ([size, colorScheme]) =>
          () =>
            looks(`${size} ${colorScheme}`, {
              ...(size === "phone" ? phone : desktop),
              colorScheme,
            }),
      ),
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
