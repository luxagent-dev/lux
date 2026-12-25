// Failures: a page's Markdown and the page disagree; a count on the accuracy
// page doesn't match its own table; its downloads or dates are wrong; agents can't read a page at its address
// plus ".md" or find it in llms.txt; search engines can't find it in the
// sitemap; a page lacks its own address, description, or link preview picture; a
// replay shows the wrong step, never reaches the fix, or moves when
// motion is reduced; a picture is missing; a report can't be reached by
// keyboard; the log-line demo disagrees with the server's rule; the push demo or
// the guide promises limits the product doesn't have; Copy says it worked when
// it didn't; or a page breaks the UI policy, logs an error, or scrolls sideways.
//
//   bun run build && node test/search-pages-browser.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium, type BrowserContextOptions, type Page } from "playwright";
import { parse } from "yaml";
import { contentPages } from "../app/content-pages.ts";
import { table } from "../app/content.ts";
import { startProductionApp } from "./production-app.ts";
import { deploymentRuleSchema } from "../src/deployment-inputs.ts";
import { PREVIEW_CHECKS_PER_PULL } from "../src/preview-checks.ts";
import { checkPage } from "./ui-audit.ts";

const output = "test-results/search-pages";
await mkdir(output, { recursive: true });
const app = await startProductionApp();
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const paths = Object.keys(contentPages);
const checks: string[] = [];
const read = async (path: string) => (await fetch(app.origin + path)).text();
const file = (path: string) => readFile(`content/${path}.md`, "utf8");
const facts = (markdown: string) => parse(markdown.split("---")[1]!);

async function open(path: string, options: BrowserContextOptions = {}) {
  const context = await browser.newContext(options);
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
    assert.ok(html.includes(`<h1>${title}</h1>`), `${path} has no title`);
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

// The downloads and structured data say what the page's table says.
async function studyData(source: string, rows: Record<string, string>[]) {
  const { published, updated } = facts(source);
  // A shallow checkout, such as the release queue's, credits every file to its
  // oldest commit, so only a full history knows when the study changed.
  const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8" }).trim();
  if (git("rev-parse", "--is-shallow-repository") === "false") {
    const changed = git(
      "log",
      "-1",
      "--format=%as",
      "--",
      "content/accuracy.md",
    );
    assert.ok(updated >= changed, `Set "updated" to ${changed} or later.`);
  }
  const json = JSON.parse(await read("/accuracy.json"));
  const response = await fetch(`${app.origin}/accuracy.csv`);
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
  assert.match(json.limits, /How many bugs Lux missed/);
  const html = await read("/accuracy");
  const data = JSON.parse(/ld\+json">(.*?)<\/script>/.exec(html)![1]!);
  for (const type of ["Article", "Dataset"]) {
    const entry = data["@graph"].find(
      (item: Record<string, unknown>) => item["@type"] === type,
    );
    assert.equal(entry.datePublished, published);
    assert.equal(entry.dateModified, updated);
    assert.equal(entry.publisher.name, "Lux");
  }
  for (const day of [published, updated])
    assert.match(html, new RegExp(`<time dateTime="${day}"`, "i"));
  checks.push("The study's downloads and structured data match its table");
}

async function accuracy() {
  const { context, page, errors } = await open("accuracy");
  const options = page.getByRole("option");
  const total = await options.count();
  const real = await page
    .locator('[role="option"][data-result="real"]')
    .count();
  const heading = `${real} of ${total}`;
  await page.getByText(heading, { exact: true }).waitFor();
  const source = await file("accuracy");
  // Every number that can be counted, counted again from the table.
  const rows = table(source.split("## Every report")[1]!);
  const tally = (name: string, value: string) =>
    rows.filter((row) => row[name] === value).length;
  const share = (part: number) => `${Math.round((part / total) * 100)}%`;
  const arguable = tally("Result", "Arguable");
  const details = rows.filter((row) => row["Wrong detail"]).length;
  assert.equal(rows.length, total);
  assert.equal(tally("Result", "Real"), real);
  assert.equal(tally("Result", "Wrong"), 0);
  assert.equal(new Set(rows.map(({ App }) => App)).size, 7);
  for (const claim of [
    `reported ${total} bugs in seven`,
    `${real} (${share(real)}) were real, ${arguable} (${share(arguable)}) were arguable, and none were wrong`,
    `${details} of the ${total} got a detail wrong`,
    `${details} reports also got a detail wrong`,
    `${arguable} of the ${total} were arguable`,
    `${tally("Severity", "Medium")} reports medium and ${tally("Severity", "Low")} low`,
    `${real} were real, ${arguable} were arguable, none were wrong, and ${details} got a detail wrong`,
  ])
    assert.ok(source.includes(claim), claim);
  await studyData(source, rows);
  // Every report opens by keyboard, in every arrangement.
  const list = page.getByRole("listbox", { name: "Bug reports" });
  for (const view of ["By app", "By result", "All"]) {
    await page.getByText(view, { exact: true }).click();
    await page.waitForTimeout(700);
    await page.screenshot({ path: `${output}/accuracy ${view}.png` });
    await list.focus();
    await page.keyboard.press("Home");
    const seen = new Set<string | null>();
    for (let index = 0; index < total; index++) {
      seen.add(await list.getAttribute("aria-activedescendant"));
      await page.keyboard.press("ArrowRight");
    }
    assert.equal(seen.size, total, `${view}: some reports can't be reached`);
  }
  assert.deepEqual(errors, []);
  await context.close();
  checks.push(`All ${total} reports open by keyboard in every arrangement`);
}

async function replays() {
  const { context, page, errors } = await open("bugs", {
    reducedMotion: "reduce",
  });
  const bugs = page.locator("article, section").filter({
    has: page.getByRole("button", { name: /^(Play|Play the fix|Play again):/ }),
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
      }
    }
  }
  // Reduced motion: nothing plays until it is asked to.
  assert.equal(await page.getByRole("button", { name: /^Pause/ }).count(), 0);
  assert.deepEqual(errors, []);
  await context.close();

  const moving = await open("bugs");
  const first = moving.page.locator("ol").first().locator("button");
  await moving.page
    .getByRole("button", { name: /^Pause:/ })
    .first()
    .waitFor();
  await moving.page.waitForFunction(
    (last) => last?.getAttribute("aria-current") === "step",
    await first.last().elementHandle(),
    { timeout: 20_000 },
  );
  await moving.page.screenshot({ path: `${output}/bugs replayed.png` });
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
  await push.click();
  await push.click();
  await page.getByText("Stopped. A newer commit replaced it.").waitFor();
  await page.getByText("Lux results for commit 60c4e9a").waitFor();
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
  for (const path of paths) {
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
    await context.close();
  }
  assert.equal(problems.join("\n"), "", name);
  checks.push(`Every page follows the UI policy: ${name}`);
}

const phone = { viewport: { width: 390, height: 844 }, hasTouch: true };
const desktop = { viewport: { width: 1440, height: 900 } };
try {
  const results = await Promise.allSettled([
    agentsAndSearch(),
    previews(),
    limits(),
    accuracy(),
    replays(),
    logLine(),
    pushes(),
    copying(),
  ]);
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
  await browser.close();
  app.close();
}
