// Failures: switching between Tests and Fixes waits for the network, empties
// the page, reads the GitHub connection again, or moves a tab or its number;
// one number shows before the other; a refresh in the background never shows;
// a failed read or a missing connection looks like an empty list.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-review-tabs-"));
const output = "test-results/review-tabs";
await mkdir(output, { recursive: true });
process.env.OPENAI_API_KEY = "offline-test-not-real";
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);

const CONNECTION = "/api/deployments/github";
const REPOSITORIES = "/api/deployments/github/repositories";
const CHECKS = "/api/deployments/github/preview-checks";
const SEARCH = "/api/reviews/search";
const createdAt = new Date().toISOString();
const check = (number: number) => ({
  id: `00000000-0000-4000-8000-0000000000${number}`,
  repository: "acme/shop",
  sha: "b".repeat(40),
  state: "reported",
  reason: null,
  runId: null,
  createdAt,
  pullRequest: { number, title: `Tested change ${number}` },
  result: { bugs: 0, earlier: [], finished: true },
});
const fix = (number: number) => ({
  id: String(number),
  sha: "a".repeat(40),
  title: `Lux fix ${number}`,
  url: `https://github.com/acme/shop/pull/${number}`,
  createdAt,
  draft: false,
  author: "lux",
  publication: { findingId: `f${number}`, current: true },
  evidence: null,
});

async function open(width: number, hash: string, installed = true) {
  const page = await browser.newPage({
    viewport: { width, height: 900 },
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const server = {
    delay: 150,
    failing: "",
    calls: [] as string[],
    checks: Array.from({ length: 12 }, (_, index) => check(30 + index)),
    fixes: [fix(7), fix(8), fix(9)],
    repositories: ["acme/shop", "acme/docs"],
  };
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const answers: Record<string, () => unknown> = {
      [CONNECTION]: () => ({
        configured: true,
        installations: installed
          ? [{ installation_id: 1, account_login: "acme" }]
          : [],
        rules: [],
      }),
      [REPOSITORIES]: () => ({
        repositories: server.repositories.map((full_name, id) => ({
          id,
          full_name,
        })),
        hasMore: false,
      }),
      [CHECKS]: () => ({ checks: server.checks }),
      [SEARCH]: () => ({
        repository: "acme/shop",
        targetBranch: "main",
        hasMore: false,
        bugs: server.fixes,
      }),
    };
    const answer = answers[path];
    if (!answer) return route.continue();
    server.calls.push(path);
    const failed = server.failing === path;
    await new Promise((resolve) => setTimeout(resolve, server.delay));
    await route
      .fulfill(
        failed
          ? { status: 503, json: { error: "GitHub did not answer." } }
          : { json: answer() },
      )
      // The page can close while a slow answer waits.
      .catch(() => undefined);
  });
  await page.goto(`${app.origin}/${hash}`);
  return { page, server, errors };
}
const tab = (page: Page, name: string) =>
  page
    .getByRole("group", { name: "Reviews" })
    .getByRole("button", { name, exact: true });
const numbers = (page: Page) =>
  page
    .locator(".review-source-heading [data-count]")
    .evaluateAll((items) =>
      items.map((item) => item.getAttribute("data-count")),
    );
const show = (page: Page, tests: string, fixes: string) =>
  page.waitForFunction(
    (wanted) =>
      [...document.querySelectorAll(".review-source-heading [data-count]")]
        .map((item) => item.getAttribute("data-count"))
        .join() === wanted,
    [tests, fixes].join(),
  );
// Records each frame's tabs, numbers and loading states until told to stop.
const watch = (page: Page) =>
  page.evaluate(() => {
    const frames = new Set<string>();
    let on = true;
    const look = () => {
      if (!on) return;
      frames.add(
        JSON.stringify({
          tabs: [
            ...document.querySelectorAll(
              ".review-source-heading h1, .review-source-heading button",
            ),
          ].map((item) => item.getBoundingClientRect().x.toFixed(1)),
          numbers: [
            ...document.querySelectorAll(".review-source-heading [data-count]"),
          ].map((item) => item.getAttribute("data-count")),
          loading: [
            ...document.querySelectorAll(
              '.app-main .pending, .app-main [role="status"]',
            ),
          ]
            .map((item) => item.getAttribute("aria-label") || item.textContent)
            .filter(Boolean),
        }),
      );
      requestAnimationFrame(look);
    };
    look();
    Reflect.set(window, "stopWatching", () => {
      on = false;
      return [...frames].map((frame) => JSON.parse(frame));
    });
  });
type Frame = { tabs: string[]; numbers: string[]; loading: string[] };
const watched = (page: Page) =>
  page.evaluate(() => Reflect.get(window, "stopWatching")()) as Promise<
    Frame[]
  >;

async function switches(width: number) {
  const { page, server, errors } = await open(width, "#runs");
  await page.getByRole("heading", { name: "Runs" }).first().waitFor();
  await watch(page);
  await page.evaluate(() => (location.hash = "checks"));
  await show(page, "12", "3");
  const first = (await watched(page)).filter((frame) => frame.tabs.length);
  assert.deepEqual(
    [...new Set(first.map((frame) => frame.numbers.join()))],
    [",", "12,3"],
    "Both numbers appear together",
  );
  assert.equal(
    new Set(first.map((frame) => frame.tabs.join())).size,
    1,
    "Loading the numbers moves no tab",
  );
  const loaded = server.calls.toSorted();
  assert.deepEqual(
    loaded,
    [CONNECTION, REPOSITORIES, CHECKS, SEARCH].toSorted(),
    "The first visit reads each part once",
  );

  // From here the network never answers in time to help.
  server.delay = 60_000;
  for (const [name, row, request] of [
    ["Fixes", "Lux fix 9", SEARCH],
    ["Tests", "Tested change 30", CHECKS],
    ["Fixes", "Lux fix 9", undefined],
  ] as const) {
    server.calls.length = 0;
    await watch(page);
    await tab(page, name).click();
    await page.getByText(row).waitFor({ timeout: 2000 });
    await page.waitForTimeout(300);
    const frames = await watched(page);
    assert.equal(
      frames.length,
      1,
      `Opening ${name} changes the heading or shows a loading state: ${JSON.stringify(frames)}`,
    );
    assert.deepEqual(frames[0]!.loading, []);
    assert.deepEqual(frames[0]!.numbers, ["12", "3"]);
    // A list whose refresh is still under way is not asked for twice.
    assert.deepEqual(server.calls, request ? [request] : []);
  }
  await page.screenshot({ path: `${output}/${width}-switched.png` });
  assert.deepEqual(errors, []);
  await page.close();
}

// A first visit to Fixes holds the place of the toolbar and the list.
async function firstFixes(width: number) {
  const { page, errors } = await open(width, "reviews");
  const places = () =>
    page
      .locator(".fix-toolbar > :first-child, .fix-toolbar > :last-child")
      .evaluateAll((items) =>
        items.map((item) => {
          const { x, y } = item.getBoundingClientRect();
          return [Math.round(x), Math.round(y)];
        }),
      );
  await page.getByRole("button", { name: "Loading repositories" }).waitFor();
  assert.equal(await page.getByText("Loading GitHub").count(), 0);
  await page.getByRole("status", { name: "Loading fixes" }).waitFor();
  const waiting = await places();
  assert.equal(waiting.length, 2);
  await page.getByText("Lux fix 9").waitFor();
  assert.deepEqual(await places(), waiting, "The toolbar stays in place");
  assert.deepEqual(errors, []);
  await page.close();
}

async function refreshes(width: number) {
  const { page, server, errors } = await open(width, "#checks");
  await show(page, "12", "3");
  server.fixes = [fix(7), fix(8), fix(9), fix(10)];
  await tab(page, "Fixes").click();
  await page.getByText("Lux fix 10").waitFor();
  await show(page, "12", "4");
  // A refresh that fails keeps the list. Lux asks again later.
  server.failing = CHECKS;
  await tab(page, "Tests").click();
  await page.getByText("Tested change 30").waitFor();
  await page.waitForTimeout(400);
  assert.equal(await page.getByText("Could not load").count(), 0);
  assert.deepEqual(await numbers(page), ["12", "4"]);
  assert.deepEqual(errors, []);
  await page.close();
}

async function failures(width: number) {
  const { page, server, errors } = await open(width, "#runs");
  await page.getByRole("heading", { name: "Runs" }).first().waitFor();
  server.failing = CONNECTION;
  await page.evaluate(() => (location.hash = "checks"));
  await page.getByText("Could not load GitHub").waitFor();
  await show(page, "12", "");
  await tab(page, "Fixes").click();
  await page.getByText("Could not load GitHub").waitFor();
  server.failing = "";
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByText("Lux fix 9").waitFor();
  await show(page, "12", "3");
  assert.equal(await page.getByText("Could not load GitHub").count(), 0);
  assert.deepEqual(errors, []);
  await page.close();
}

async function disconnected(width: number) {
  const { page, server, errors } = await open(width, "reviews", false);
  await page.getByRole("heading", { name: "Connect GitHub" }).waitFor();
  await show(page, "12", "");
  await tab(page, "Tests").click();
  await page
    .getByRole("button", { name: "Choose repositories on GitHub" })
    .waitFor();
  await show(page, "12", "");
  assert(!server.calls.includes(SEARCH));
  assert.deepEqual(errors, []);
  await page.close();
}

// A change on GitHub shows once the connection is read again.
async function removed(width: number) {
  const { page, server, errors } = await open(width, "#runs");
  await page.getByRole("heading", { name: "Runs" }).first().waitFor();
  await page.clock.install();
  await page.evaluate(() => (location.hash = "checks"));
  const docs = page.getByRole("switch", { name: "acme/docs" });
  await docs.waitFor();
  await show(page, "12", "3");
  await page.evaluate(() => (location.hash = "runs"));
  await page.getByRole("heading", { name: "Runs" }).first().waitFor();
  server.repositories = ["acme/shop"];
  await page.clock.fastForward(61_000);
  await page.evaluate(() => (location.hash = "checks"));
  await page.getByRole("switch", { name: "acme/shop" }).waitFor();
  await docs.waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  await page.close();
}

const checks: string[] = [];
try {
  for (const width of [390, 1440]) {
    await Promise.all([
      switches(width),
      firstFixes(width),
      refreshes(width),
      failures(width),
      disconnected(width),
      removed(width),
    ]);
    checks.push(`${width}px`);
  }
  await writeFile(`${output}/receipt.json`, JSON.stringify({ checks }));
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
