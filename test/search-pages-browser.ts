// Failures: a page's Markdown and the page disagree; a count on the results
// page doesn't match its own table; agents can't read a page at its address
// plus ".md" or find it in llms.txt; search engines can't find it in the
// sitemap; a page lacks its own address, description, or link preview picture; a
// replay shows the wrong step, never reaches the fix, or moves when
// motion is reduced; a picture is missing; a report can't be reached by
// keyboard; the log-line demo disagrees with the server's rule; the push demo or
// the guide promises limits the product doesn't have; Copy says it worked when
// it didn't; Back loses the visitor's place; the top bar moves, reloads or loses its links between the homepage
// and a guide; or a page breaks the UI policy, logs an error, or scrolls
// sideways.
//
//   bun run build && node test/search-pages-browser.ts
import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import {
  chromium,
  firefox,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from "playwright";
import { parse } from "yaml";
import { table } from "../app/content.ts";
import { contentPages, includeHomePricing } from "../app/content-pages.ts";
import { startProductionApp } from "./production-app.ts";
import { deploymentRuleSchema } from "../src/deployment-inputs.ts";
import { PREVIEW_CHECKS_PER_PULL } from "../src/preview-checks.ts";
import { checkPage } from "./typeface-audit.ts";

const output = "test-results/search-pages";
await mkdir(output, { recursive: true });
const app = await startProductionApp();
const browser = await chromium.launch({
  ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  args: ["--host-resolver-rules=MAP lux.test localhost"],
});
// Firefox scrolls and keeps its history in its own way.
const otherBrowser = await firefox.launch();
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
      selector: ".landing > .nav *, .landing > footer *",
      rules: ["text-contrast"],
      reason:
        "The bar floats over the page and the footer over a photograph, so the checker cannot measure what is behind their text.",
    },
    {
      selector: ".nav-skip",
      rules: ["viewport-bounds"],
      reason: "The skip link waits above the screen until it has focus.",
    },
    {
      selector: "[data-glide]",
      rules: ["control-gap"],
      reason:
        "The choices of a segmented control touch, so the pointer never leaves it on the way from one to the next.",
    },
    {
      selector: "details:not([open]) > dl *",
      rules: ["content-clipping"],
      reason: "A closed report hides its details.",
    },
    {
      selector: ".sr-only",
      rules: ["content-clipping"],
      reason: "Words for screen readers only.",
    },
  ],
};
const paths = Object.keys(contentPages);
const textPages = ["guides", "pricing", "privacy", "terms", "support"];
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
    /^- \[Guides\]\(https?:\/\/[^/]+\/guides\.md\): how to find bugs with Lux and keep them fixed$/m,
  );
  assert.equal(sitemap.match(/\/guides<\/loc>/g)?.length, 1);

  for (const [guide, target] of [
    ["beyond-code-review", "model-release-dates"],
    ["keep-bugs-fixed", "model-release-dates"],
    ["claude-code-and-codex", "dailyo"],
  ]) {
    const source = await file(`guides/${guide}`);
    assert.ok(source.includes(`](/results#${target})`), guide);
  }
  assert.ok(llms.includes("/pricing)"), "The index links to pricing");
  for (const path of ["home", "guides", "privacy", "terms", "support"]) {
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
    const markdown = plain(await response.text());
    const { page, context } = await open(path === "home" ? "" : path);
    try {
      const href = await page
        .locator('link[rel="alternate"][type="text/markdown"]')
        .getAttribute("href");
      assert.equal(new URL(href!, app.origin).pathname, address);
      // Read the page's own copy in order, excluding the interactive demos.
      const selector =
        path === "home"
          ? [
              "#top .hero-copy",
              "main > section:not(#pricing, #replay) > div > div:has(> h2)",
              "#how-it-works article > div:first-child",
              "#features article",
              ...(includeHomePricing ? ["#pricing"] : []),
            ].join(", ")
          : "main header, main article";
      const visible = await page.locator(selector).evaluateAll((blocks) =>
        blocks
          .map((block) => {
            const copy = block.cloneNode(true) as Element;
            // Step numbers and controls belong to the interactive demo.
            if (block.closest("#how-it-works")) {
              copy.querySelector("h3 > span")?.remove();
              copy.querySelector('a[href="#console"]')?.remove();
            }
            return copy.textContent;
          })
          .join(" "),
      );
      assert.ok(
        markdown === plain(visible),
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

const plainText = (text: string) =>
  text.replace(/\s+/g, " ").replaceAll("’", "'").toLowerCase();

// The downloads and structured data say what the page's table says.
async function downloads(source: string, rows: Record<string, string>[]) {
  const { published, updated } = facts(source);
  const json = JSON.parse(await read("/results.json"));
  const response = await fetch(`${app.origin}/results.csv`);
  assert.match(response.headers.get("content-type")!, /^text\/csv/);
  const cells = [
    ...(await response.text()).matchAll(/"((?:[^"]|"")*)"(?:,|\r\n)/g),
  ].map(([, text]) => text!.replaceAll('""', '"'));
  const names = cells.slice(0, 8);
  assert.equal(cells.length, (rows.length + 1) * names.length);
  const saved = rows.map((_, index) =>
    Object.fromEntries(
      names.map((name, at) => [name, cells[(index + 1) * 8 + at]!]),
    ),
  );
  assert.deepEqual(saved, json.reports, "The CSV and the JSON disagree.");
  for (const [index, row] of rows.entries()) {
    const { replay_url, ...report } = saved[index]!;
    assert.deepEqual(report, {
      report: row.Report,
      app: row.App,
      severity: row.Severity!.toLowerCase(),
      result: row.Result!.toLowerCase(),
      replay_showed: row["What the replay showed"],
      why: row.Why,
      wrong_detail: row["Wrong detail"],
    });
    assert.equal(Boolean(replay_url), Boolean(row.Replay));
    // A spreadsheet runs a cell that starts like this as a formula.
    for (const value of Object.values(report))
      assert.doesNotMatch(value!, /^[=+@\t-]/);
  }
  assert.match(json.method, /did not measure the bugs it missed/);
  const limit =
    "They could see later fixes, but had to judge from the replay alone.";
  assert.ok(json.method.includes(limit));
  assert.ok(source.includes(limit));
  const html = await read("/results");
  assert.ok(html.includes(limit));
  const data = JSON.parse(/ld\+json">(.*?)<\/script>/.exec(html)![1]!);
  for (const type of ["Article", "Dataset"]) {
    const entry = data["@graph"].find(
      (item: Record<string, unknown>) => item["@type"] === type,
    );
    assert.equal(entry.datePublished, published);
    assert.equal(entry.dateModified, updated);
  }
  checks.push("The downloads and structured data match the page's table");
}

async function everyReport() {
  const { context, page, errors } = await open("results");
  const source = await file("results");
  // Every number that can be counted, counted again from the table.
  const rows = table(source.split("## All 86 reports")[1]!.split("\n## ")[0]!);
  const total = rows.length;
  const tally = (name: string, value: string) =>
    rows.filter((row) => row[name] === value).length;
  const real = tally("Result", "Real");
  const arguable = tally("Result", "Arguable");
  const details = rows.filter((row) => row["Wrong detail"]).length;
  assert.equal(new Set(rows.map(({ App }) => App)).size, 7);
  for (const claim of [
    `reported ${total} bugs in seven apps`,
    `**${real} real.**`,
    `**${arguable} arguable.**`,
    `**${tally("Result", "Wrong")} wrong.**`,
    `${details} of the ${total} also got a detail wrong`,
    `${tally("Severity", "Medium")} reports medium and ${tally("Severity", "Low")} low`,
    `${real} were real, ${arguable} were arguable, none were wrong, and ${details} got a detail wrong`,
  ])
    assert.ok(source.includes(claim), claim);
  await downloads(source, rows);

  // Every report opens by keyboard and says what its replay showed.
  const list = page.locator("#reports > li:visible");
  await page.getByRole("button", { name: `Show all ${total}` }).click();
  assert.equal(await list.count(), total);
  await page.locator("#reports summary").first().focus();
  const seen = new Set<string>();
  for (let index = 0; index < total; index++) {
    await page.keyboard.press("Enter");
    const open = page.locator("#reports details[open]");
    seen.add((await open.last().innerText()).replace(/\s+/g, " "));
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
  }
  assert.equal(seen.size, total, "Some reports can't be reached.");
  const texts = plainText([...seen].join(" "));
  for (const row of rows)
    for (const name of ["Report", "What the replay showed", "Why"])
      assert.ok(
        texts.includes(plainText(row[name]!.replaceAll("`", ""))),
        row[name],
      );

  // Each filter shows what the table counts.
  const result = page.getByRole("group", { name: "Result" });
  for (const [name, count] of [
    ["Real", real],
    ["Arguable", arguable],
    ["Wrong detail", details],
  ] as const) {
    await result.getByRole("button", { name, exact: true }).click();
    await page.getByText(`${count} reports`, { exact: true }).waitFor();
    assert.equal(await list.count(), count);
  }
  await result.getByRole("button", { name: "All", exact: true }).click();
  await page.getByRole("button", { name: "All apps" }).click();
  await page.getByRole("menuitemradio", { name: /^Hexmix/ }).click();
  assert.equal(await list.count(), tally("App", "Hexmix"));
  await page.screenshot({ path: `${output}/reports.png` });

  // The two older pages lead here, and a link to one bug still finds it.
  for (const path of ["/bugs", "/accuracy", "/bugs.md", "/accuracy.md"]) {
    const moved = await fetch(app.origin + path, { redirect: "manual" });
    assert.equal(moved.status, 308, path);
    assert.equal(
      new URL(moved.headers.get("location")!, app.origin).pathname,
      path.endsWith(".md") ? "/results.md" : "/results",
    );
  }
  await page.goto(`${app.origin}/accuracy#report-85`);
  assert.ok(page.url().endsWith("/results#report-85"));
  const last = page.locator("#report-85 summary");
  await last.waitFor();
  assert.ok(
    (await last.innerText()).includes(rows[85]!.Report!.replaceAll("`", "")),
  );
  const atReport = (number: number) =>
    page.waitForFunction((id) => {
      const { top } = document
        .querySelector(`#report-${id} summary`)!
        .getBoundingClientRect();
      return top > 0 && top < innerHeight;
    }, number);
  await atReport(85);
  await result.getByRole("button", { name: "Arguable", exact: true }).click();
  await result.getByRole("button", { name: "All", exact: true }).click();
  await page.getByText(`${total} reports`, { exact: true }).waitFor();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  assert.ok(
    await result.evaluate((group) => {
      const { top, bottom } = group.getBoundingClientRect();
      return bottom > 0 && top < innerHeight;
    }),
  );
  await page.goto(`${app.origin}/results#report-1`);
  await atReport(1);
  await page.goBack();
  await atReport(85);
  await page.goto(`${app.origin}/bugs#model-release-dates`);
  assert.ok(page.url().endsWith("/results#model-release-dates"));
  await page.waitForFunction(() => {
    const { top } = document
      .getElementById("model-release-dates")!
      .getBoundingClientRect();
    return top >= 0 && top < 200;
  });
  assert.deepEqual(errors, []);
  await context.close();
  checks.push(
    `All ${total} reports open by keyboard, and old links still work`,
  );
}

// A step of a recording leads to its place in the video, which plays on, and
// the lit step follows.
async function followsVideo(bug: Locator, step: Locator) {
  const video = bug.locator("video:not(.invisible)");
  await bug.getByRole("button", { name: /^Pause/ }).waitFor();
  // Watched in the page: on a busy machine a short step can end between two calls.
  const seen = await step.evaluate(
    (button, element) =>
      new Promise<{ sharp: boolean; played: number; time: number }>((done) => {
        const video = element as HTMLVideoElement;
        const until = performance.now() + 10_000;
        let from: number | undefined;
        let played = 0;
        requestAnimationFrame(function watch() {
          const { currentTime: time, paused, seeking, videoWidth } = video;
          const lit = button.getAttribute("aria-current") === "step";
          if (lit && !paused && !seeking && videoWidth) {
            from ??= time;
            played = Math.max(played, time - from);
          }
          if (played > 0.2 || performance.now() > until)
            done({ sharp: videoWidth >= 2 * 1120, played, time });
          else requestAnimationFrame(watch);
        });
      }),
    await video.elementHandle(),
  );
  assert.ok(seen.sharp, "The video is not sharp.");
  assert.ok(
    seen.played > 0.2,
    `${await step.textContent()}: not lit while it plays, at ${seen.time}`,
  );
}

async function replays() {
  const { context, page, errors } = await open("results", {
    reducedMotion: "reduce",
  });
  const bugs = page.locator("section").filter({
    has: page.getByRole("button", {
      name: /^(Pause|Play|Play the fix|Play again):/,
    }),
  });
  const names = await page
    .getByRole("button", { name: /^Play:/ })
    .evaluateAll((buttons) => buttons.length);
  assert.equal(names, 6);
  for (let index = 0; index < names; index++) {
    const bug = bugs.nth(index);
    await bug.scrollIntoViewIfNeeded();
    for (const take of ["The bug", "After the fix"]) {
      await bug.getByText(take, { exact: true }).click();
      const steps = bug.locator("ol button");
      for (let step = 0; step < (await steps.count()); step++) {
        await steps.nth(step).click();
        const shown = bug.locator("img[data-shown]");
        assert.equal(await shown.count(), 1);
        await page.waitForFunction(
          (image) => (image as HTMLImageElement).naturalWidth > 0,
          await shown.elementHandle(),
        );
        assert.ok(await shown.getAttribute("alt"));
        await followsVideo(bug, steps.nth(step));
      }
    }
  }
  assert.deepEqual(errors, []);
  await context.close();

  // Reduced motion: nothing plays until it is asked to, and no video loads
  // before its bug is near the screen.
  const still = await open("results", { reducedMotion: "reduce" });
  await still.page.setViewportSize({ width: 320, height: 100 });
  await still.page.reload();
  await still.page.waitForTimeout(800);
  const early = await still.page
    .locator("video")
    .evaluateAll((videos) =>
      videos
        .filter((video) => video.getBoundingClientRect().top > 100 + 600)
        .map((video) => (video as HTMLVideoElement).readyState),
    );
  assert.ok(early.length > 0 && early.every((state) => state === 0));
  await still.page
    .locator("video")
    .first()
    .evaluate((video) => video.scrollIntoView({ block: "center" }));
  await still.page.waitForTimeout(1200);
  assert.equal(
    await still.page.getByRole("button", { name: /^Pause/ }).count(),
    0,
  );
  assert.ok(
    await still.page
      .locator("video")
      .evaluateAll((all) =>
        all.every((video) => (video as HTMLVideoElement).paused),
      ),
  );
  assert.deepEqual(still.errors, []);
  await still.context.close();

  const moving = await open("results");
  const first = moving.page.locator("main ol").first().locator("button");
  await moving.page
    .locator("main section img")
    .first()
    .evaluate((image) => image.scrollIntoView({ block: "center" }));
  await moving.page
    .getByRole("button", { name: /^Pause:/ })
    .first()
    .waitFor();
  await moving.page.waitForFunction(
    (last) => last?.getAttribute("aria-current") === "step",
    await first.last().elementHandle(),
    { timeout: 30_000 },
  );
  await moving.page.screenshot({ path: `${output}/results replayed.png` });
  await moving.context.close();
  checks.push("Each bug replays every step, before and after its fix");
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
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: app.origin,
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
  for (const path of [...paths, ...textPages]) {
    const { context, page, errors } = await open(path, {
      ...options,
      reducedMotion: "reduce",
    });
    const file = `${output}/${path.replaceAll("/", " ")} ${name}`;
    await page.screenshot({ path: `${file}.png`, fullPage: true });
    // A zoomed bug picture reaches past its frame, which clips it. The checker
    // counts the hidden part as behind the text, so measure it at its own size.
    await page.addStyleTag({
      content: `.landing [style*="scale("] { transform: none !important }`,
    });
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

// Going from the homepage to a guide and back must feel like one site.
async function oneSite(name: string, options: BrowserContextOptions) {
  const { context, page, errors } = await open("", options);
  let fonts = 0;
  let loads = 0;
  page.on("request", (request) => {
    if (request.resourceType() === "font") fonts++;
    if (request.isNavigationRequest()) loads++;
  });
  // Where every part of the top bar is, on every frame. Also where the title, the
  // list and the footer of Guides are, against the first frame that shows them.
  await page.evaluate(() => {
    const seen = new Set<string>();
    const shifts: { at: number; value: number; footer: boolean }[] = [];
    // From the last frame of one page to the first of the next, where either is so
    // short that its footer is on screen. The footer has another place on the next
    // page, so the browser counts a shift, though nothing moved on either page.
    const swaps: { from: number; to: number }[] = [];
    const visits: { frames: number; parts: number; moved: string[] }[] = [];
    Object.assign(window, { seen, shifts, swaps, visits });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        shifts.push({
          at: entry.startTime,
          value: (entry as any).value,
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
        if (location.pathname === "/guides")
          visits.push({ frames: 0, parts: 0, moved: [] });
      }
      last = now;
      if (location.pathname !== "/guides") return;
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
        [...document.querySelectorAll(".nav-bar, .nav-bar a")]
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
  const watchGuides = async (visit: number) => {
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
  // At the end of the page the bar is joined. A busy machine takes longer.
  await page.locator(".nav[data-docked]").waitFor();
  await page.waitForFunction(
    () => {
      const nav = document.querySelector(".nav[data-docked]");
      if (
        !nav ||
        nav
          .getAnimations({ subtree: true })
          .some((move) => move.playState !== "finished")
      )
        return false;
      (window as any).look();
      return true;
    },
    undefined,
    { timeout: 20_000 },
  );
  await footer.getByRole("link", { name: "Guides" }).click();
  await page.getByRole("heading", { level: 1, name: "Guides" }).waitFor();
  const list = page.locator("main li");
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
  await watchGuides(1);
  // The first guide is on screen, so the click doesn't scroll the list.
  const { title: firstGuide } = facts(await file(guides[0]!));
  await page.getByRole("link", { name: firstGuide, exact: true }).click();
  await page.getByRole("heading", { level: 1, name: firstGuide }).waitFor();
  await page.waitForTimeout(800);
  assert.equal(await page.evaluate(() => scrollY), 0);
  await page.getByRole("link", { name: "All guides" }).click();
  await page.waitForURL(`${app.origin}/guides`);
  await watchGuides(2);
  await page.getByRole("link", { name: "Lux home" }).click();
  await page.waitForURL(`${app.origin}/`);
  await page.getByRole("region", { name: "Product" }).waitFor();
  await page.waitForTimeout(800);
  const { bars, shift, visits } = await page.evaluate(() => {
    const { seen, shifts, swaps, visits } = window as any;
    return {
      bars: [...(seen as Set<string>)],
      visits: visits as { frames: number; parts: number; moved: string[] }[],
      shift: (shifts as { at: number; value: number; footer: boolean }[])
        .filter(
          ({ at, footer }) =>
            !footer ||
            !(swaps as { from: number; to: number }[]).some(
              ({ from, to }) => at >= from && at < to,
            ),
        )
        .reduce((sum, { value }) => sum + value, 0),
    };
  });
  assert.equal(visits.length, 2);
  for (const { parts, moved } of visits) {
    assert.equal(parts, guides.length + 2);
    assert.deepEqual(moved.slice(0, 3), [], "Guides moved after it appeared.");
  }
  assert.equal(bars.length, 1, `The top bar moved: ${bars.join("\n")}`);
  assert.ok(shift < 0.01, `The page jumped by ${shift}.`);
  assert.equal(loads, 0, "A link between public pages reloaded the site.");
  assert.equal(fonts, 0, "The fonts loaded again.");

  const bar = page.getByRole("navigation", { name: "Primary" });
  await page.goto(`${app.origin}/guides/test-mcp-server`);
  assert.equal(await bar.getByRole("link", { name: "Dashboard" }).count(), 0);
  // From any page, the bar's links lead to the homepage's sections.
  await bar.getByRole("link", { name: "Features" }).click();
  await page.waitForURL(`${app.origin}/#features`);
  await page.waitForFunction(
    () =>
      Math.abs(
        document.getElementById("features")!.getBoundingClientRect().top,
      ) < 150,
  );
  assert.deepEqual(errors, []);
  await context.close();
  checks.push(`${name}: the top bar stays in place from page to page`);
}

// What moved the page, so a failure shows it. The two trips to Features stay together.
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
      document.querySelector<HTMLElement>('.nav a[href="#features"]')!.click(),
    );

  // A busy browser can report the same position twice mid-scroll. Check that
  // the Features section has reached its target before recording the position.
  const scrollEnd = async () => {
    const position = await page.evaluate(async () => {
      const until = performance.now() + 20_000;
      const features = document.getElementById("features")!;
      const atFeatures = () =>
        Math.abs(
          features.getBoundingClientRect().top -
            parseFloat(getComputedStyle(features).scrollMarginTop),
        ) < 4;
      for (let last = -1; last !== scrollY || last < 1000 || !atFeatures();) {
        if (performance.now() > until) return null;
        last = scrollY;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      return scrollY;
    });
    assert.ok(
      position !== null,
      `${name}: 20 seconds after a section link, the page is at ${await place()} and not at rest in the section.`,
    );
    return position;
  };

  for (const link of ["See what a test costs", "Privacy", "Terms", "Guides"])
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
  await page
    .getByRole("navigation", { name: "Primary" })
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
    const links = ["#features", "#top"].map((href) =>
      document.querySelector<HTMLElement>(`.nav a[href="${href}"]`)!,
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
  const { context, page, errors } = await open("");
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
  checks.push("Pages open on plain http, and when a place can't be kept");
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
      const bar = document.querySelector(".nav-bar");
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
      /^Lux \d+ \d+; Dashboard \d+ \d+$/,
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
  await page.getByRole("link", { name: "See the test run" }).click();
  await page.waitForURL((url) => url.hash === "#console");
  assert.equal(new URL(page.url()).pathname, "/home");
  await product
    .getByText("Open the same link as someone else", { exact: true })
    .waitFor();
  await context.close();
  checks.push(`${name}: someone who is signed in gets one Dashboard button`);
}

// The old address serves the public homepage but only "/" is advertised.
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

const phone = { viewport: { width: 390, height: 844 }, hasTouch: true };
const desktop = { viewport: { width: 1440, height: 900 } };
try {
  const results = await Promise.allSettled([
    agentsAndSearch(),
    previews(),
    limits(),
    everyReport(),
    replays(),
    logLine(),
    pushes(),
    copying(),
    oneSite("phone", phone),
    oneSite("desktop", desktop),
    signedIn("phone", phone),
    signedIn("desktop", desktop),
    oneAddress(),
    plainHttp(),
    quickClicks("Chrome"),
    quickClicks("Firefox", otherBrowser),
    goingBack("phone", phone),
    goingBack("desktop", desktop),
  ]);
  // On their own, so other work doesn't change how far a scroll has come.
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
  await Promise.all([browser.close(), otherBrowser.close()]);
  app.close();
}
