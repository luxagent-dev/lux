import { copyMediaFixture } from "./media-fixture.ts";
import { auditViewports, checkPage, onPage } from "./ui-audit.ts";
import { assertSteadyHover, launchWithScrollbars } from "./steady-hover.ts";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  open,
  readFile,
  writeFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";
import { listReviews, decideReview } from "../src/reviews.ts";
const options = process.argv.slice(2);
assert(
  options.every((option) => option === "--cli-only"),
  "Unknown review browser option.",
);
const cliOnly = options.includes("--cli-only");
const directory = await mkdtemp(join(tmpdir(), "lux-review-journey-"));
const output = "artifacts/reviews/ui";
const headingRepository = "gholtzap/hexmix";
await mkdir(output, { recursive: true });
const app = await createLux({ directory, port: 0, worker: false });
const sha = "a".repeat(40),
  calls: any[] = [];
let empty = false,
  offPage = false,
  paged = false,
  fail = false,
  connected = true,
  mediaFailed = false;
const focus = {
  before: { x: 10, y: 10, width: 25, height: 30 },
  after: { x: 10, y: 10, width: 25, height: 30 },
};
let pulls: any[] = [];
const reset = () => {
  pulls = Array.from({ length: 20 }, (_, i) => ({
    number: i + 1,
    html_url: `https://github.com/${headingRepository}/pull/${i + 1}`,
    created_at: new Date(Date.UTC(2026, 9, 1) + i * 1000).toISOString(),
    title: i
      ? "Keep the latest selected palette " + (i + 1)
      : "Separate removal from saved-palette actions",
    state: "open",
    draft: i === 2,
    head: { sha },
    base: { ref: "main", repo: { full_name: "gholtzap/hexmix" } },
    user: { login: "lux" },
    body:
      "```patch-review\n" +
      JSON.stringify({
        commit: sha,
        kind: i === 1 || i === 2 ? "video" : "image",
        before:
          "https://media.example.test/before." +
          (i === 1 || i === 2 ? "mp4" : "png"),
        after:
          "https://media.example.test/after." +
          (i === 1 || i === 2 ? "mp4" : "png"),
        summary:
          "Choose a saved palette. Removal has its own action so it is harder to select by mistake.",
        steps: ["Open saved palettes", "Open the palette actions"],
        ...(i < 2 ? {} : { focus }),
      }) +
      "\n```",
  }));
};
reset();
await copyMediaFixture("review.mp4", join(directory, "clip.mp4"));
await copyMediaFixture("review.png", join(directory, "image.png"));
const api = async (path: string, method = "GET", body?: any): Promise<any> => {
  calls.push({ path, method, body });
  if (path === "/user") return { login: "human" };
  if (path === `/repos/${headingRepository}`)
    return {
      default_branch: "main",
      permissions: { push: true },
      allow_squash_merge: true,
    };
  if (path.includes("/pulls?")) {
    const query = new URL(path, "https://api.github.com").searchParams;
    const rows = paged
      ? query.get("page") === "1"
        ? [
            pulls[0],
            pulls[1],
            ...Array.from({ length: 98 }, (_, i) => ({
              ...pulls[1],
              number: i + 1000,
              body: "Code review only",
              created_at: new Date(
                Date.UTC(2026, 9, 1) + 1000 + i,
              ).toISOString(),
            })),
          ]
        : pulls.slice(2, 19)
      : empty
        ? []
        : pulls.filter(
            (p) => p.state === "open" && (!offPage || p.number !== 2),
          );
    return query.get("sort") === "created" && query.get("direction") === "asc"
      ? rows
      : [...rows].reverse();
  }
  if (path.endsWith("/check-runs?per_page=100"))
    return {
      total_count: 1,
      check_runs: [{ status: "completed", conclusion: "success" }],
    };
  if (path.endsWith("/status?per_page=100"))
    return { total_count: 0, state: "pending" };
  if (path.endsWith("/comments?per_page=100")) return [];
  const number = Number(path.match(/\/(?:pulls|issues)\/(\d+)/)?.[1]);
  const pr = pulls.find((p) => p.number === number);
  if (method === "GET" && pr) return pr;
  if (path.endsWith("/merge")) {
    pr.state = "closed";
    return { merged: true };
  }
  if (method === "PATCH") {
    pr.state = "closed";
    return pr;
  }
  if (path.endsWith("/comments")) return {};
  throw new Error("Unexpected request " + path);
};
const original = app.server.listeners("request")[0] as any;
app.server.removeAllListeners("request");
app.server.on("request", async (req, res) => {
  const url = new URL(req.url || "/", app.origin);
  if (url.pathname.startsWith("/review-fixture/")) {
    res.removeHeader("Content-Security-Policy");
    const video = url.pathname.endsWith(".mp4");
    if (mediaFailed) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": video ? "video/mp4" : "image/png" });
    res.end(await readFile(join(directory, video ? "clip.mp4" : "image.png")));
    return;
  }
  if (/^\/api\/(reviews|deployments\/github)/.test(url.pathname)) {
    try {
      let body: any = {};
      if (req.method === "POST") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        body = JSON.parse(Buffer.concat(chunks).toString());
      }
      if (fail) throw new Error("Reconnect GitHub in Settings.");
      let result: any;
      if (url.pathname.endsWith("/preview-checks")) result = { checks: [] };
      else if (url.pathname === "/api/deployments/github")
        result = {
          rules: [],
          configured: true,
          installations: connected
            ? [
                {
                  installation_id: 42,
                  account_login: headingRepository.split("/")[0],
                },
              ]
            : [],
        };
      else if (url.pathname.endsWith("/repositories"))
        result = {
          repositories: [{ id: 1, full_name: headingRepository }],
          hasMore: false,
        };
      else if (url.pathname.endsWith("/search")) {
        result = await listReviews(api, body);
        result.bugs = result.bugs.map((b: any) => ({
          ...b,
          evidence: b.evidence
            ? {
                ...b.evidence,
                before:
                  app.origin +
                  "/review-fixture/before." +
                  (b.evidence.kind === "video" ? "mp4" : "png") +
                  (mediaFailed ? "?failed=1" : ""),
                after:
                  app.origin +
                  "/review-fixture/after." +
                  (b.evidence.kind === "video" ? "mp4" : "png") +
                  (mediaFailed ? "?failed=1" : ""),
              }
            : null,
        }));
      } else result = await decideReview(api, body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: (e as Error).message }));
    }
    return;
  }
  return original(req, res);
});
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const browser = await chromium.launch();
const receipts: unknown[] = [];

// The X of a panel gives the focus back to the button that opened the panel.
async function focusIsOn(page: Page, name: string) {
  await page.waitForFunction(
    (name) =>
      document.activeElement?.getAttribute("aria-label")?.startsWith(name) ||
      document.activeElement?.textContent?.trim() === name,
    name,
    { timeout: 5000 },
  );
}

// How far a finger can land from the middle of the X, and how far the X is
// from the middle of the title's first line.
async function closeArea(page: Page, name: string) {
  const button = page.getByRole("button", { name, exact: true });
  await button.waitFor();
  await button.evaluate((element) =>
    element.scrollIntoView({ block: "center" }),
  );
  return button.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    const answers = (x: number, y: number) =>
      element.contains(document.elementFromPoint(x, y));
    let width = 0;
    let height = 0;
    for (let step = -40; step <= 40; step++) {
      if (answers(x + step, y)) width++;
      if (answers(x, y + step)) height++;
    }
    const title = element
      .closest(".sheet-heading, .review-queue-heading")
      ?.querySelector("h2, h3");
    let offTitle = 0;
    if (title) {
      const text = document.createRange();
      text.selectNodeContents(title);
      const line = text.getClientRects()[0]!;
      offTitle = Math.abs(line.top + line.height / 2 - y);
    }
    return { square: [box.width, box.height], width, height, offTitle };
  });
}

try {
  if (cliOnly) {
    const artifact = "artifacts/reviews/lintapple.json";
    await rm(artifact, { force: true });
    // This independent contracts check must use the actual CLI and interaction
    // policy. It does not repeat the functional browser journey below.
    let failed = false;
    let report: { runs: unknown[]; findings: unknown[] } | undefined;
    const config = join(directory, "review-policy.json");
    // Like the dashboard audits, resolve the console tokens at each window
    // size. A single combined policy would allow desktop sizes on phones.
    const deadline = Date.now() + 180000;
    for (const viewport of policy.viewports ?? auditViewports) {
      const probe = await browser.newPage({ viewport });
      await probe.goto(
        app.origin + "/reviews/" + headingRepository + "/pull/1",
      );
      await probe.locator("[data-review-ready]").waitFor();
      const resolved = await onPage(probe, policy);
      await probe.close();
      await writeFile(
        config,
        JSON.stringify({ ...resolved, viewports: [viewport] }),
      );
      const outputFile = await open(join(directory, "review.json"), "w");
      let status;
      try {
        const child = spawn(
          "bun",
          [
            "run",
            "--silent",
            "lint:ui",
            "--config",
            config,
            "--ready",
            "[data-review-ready]",
            "--interactions",
            "test/review-tooltip-interactions.json",
            "--json",
          ],
          {
            env: {
              ...process.env,
              LUX_UI_URL:
                app.origin + "/reviews/" + headingRepository + "/pull/1",
            },
            timeout: Math.max(1, deadline - Date.now()),
            stdio: ["ignore", outputFile.fd, "inherit"],
          },
        );
        [status] = await once(child, "close");
      } finally {
        await outputFile.close();
      }
      assert(status === 0 || status === 1, "The review CLI did not complete.");
      failed ||= status !== 0;
      const part = JSON.parse(
        await readFile(join(directory, "review.json"), "utf8"),
      );
      assert(Array.isArray(part.findings), "Missing review findings.");
      for (const { rule, selector, viewport, colorScheme } of part.findings) {
        console.error(
          JSON.stringify({
            rule,
            element: selector,
            width: viewport.width,
            theme: colorScheme,
          }),
        );
      }

      assert(
        part.runs?.length > 0,
        "The Lintapple CLI must inspect the review page.",
      );
      if (!report) report = part;
      else {
        report.runs.push(...part.runs);
        report.findings.push(...part.findings);
      }
    }
    assert(report);
    await writeFile(artifact, JSON.stringify(report, null, 2));
    assert.equal(
      report.findings.length,
      0,
      "The review CLI found UI policy violations.",
    );
    assert(!failed, "The review CLI failed.");
    console.log("Review UI command check passed.");
  } else {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 1000 },
      reducedMotion: "reduce",
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const action = async (name: string) =>
      page.getByRole("button", { name, exact: true }).click();
    const capture = async (state: string) => {
      await page.mouse.move(0, 0);
      await page.getByRole("heading", { level: 1 }).click();
      const report = await checkPage(page, policy);
      assert.deepEqual(report.findings, [], state);
      await page.screenshot({ path: `${output}/${state}.png`, fullPage: true });
      receipts.push({ state, report });
    };
    const viewer = await browser.newPage();
    await viewer.route("**/api/state*", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        json: { ...(await response.json()), permissions: ["read"] },
      });
    });
    await viewer.route(
      "**/api/deployments/github/repositories?*",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "Temporarily unavailable." },
        }),
      { times: 1 },
    );
    await viewer.goto(app.origin + "/reviews/" + headingRepository + "/pull/1");
    await viewer
      .getByRole("heading", { name: "Could not load GitHub" })
      .waitFor();
    await viewer.getByRole("button", { name: /^Choose repository/ }).click();
    await viewer.getByLabel("Search repositories", { exact: true }).waitFor();
    assert.equal(
      await viewer.getByText("No repositories selected.").count(),
      0,
    );
    await viewer.keyboard.press("Escape");
    await viewer.route("**/api/deployments/github/repositories?*", (route) =>
      new URL(route.request().url()).searchParams.get("page") === "1"
        ? route.fulfill({
            json: {
              repositories: [{ id: 1, full_name: headingRepository }],
              hasMore: true,
            },
          })
        : route.fulfill({
            status: 403,
            json: {
              error: "Your workspace role does not permit this operation.",
            },
          }),
    );
    await viewer.getByRole("button", { name: "Try again" }).click();
    await viewer.locator('[data-recording-ready="true"]').waitFor();
    assert.equal(
      await viewer
        .getByRole("button", { name: /^(Request changes|Merge to )/ })
        .count(),
      0,
    );
    await viewer.getByRole("button", { name: "More review actions" }).click();
    await viewer.getByRole("menuitem", { name: "Move to back" }).waitFor();
    assert.equal(
      await viewer.getByRole("menuitem", { name: "Close PR" }).count(),
      0,
    );
    await viewer.keyboard.press("Escape");
    await viewer.getByRole("button", { name: /^Choose repository/ }).click();
    await viewer.getByRole("button", { name: "More repositories" }).click();
    await viewer.getByText("Ask your Lux administrator for access.").waitFor();
    await viewer.keyboard.press("Escape");
    assert.equal(
      await viewer.getByRole("button", { name: "Try again" }).count(),
      0,
    );
    await viewer.close();

    // An answer arriving after the reviewer left must not reopen the review.
    await page.goto(app.origin + "/reviews/" + headingRepository + "/pull/1");
    await action("Request changes");
    await page.getByLabel("What should change?").fill("Keep the selection.");
    let finish = () => {};
    const waiting = new Promise<void>((resolve) => (finish = resolve));
    await page.route(
      "**/api/reviews/decision",
      async (route) => {
        await waiting;
        await route.fulfill({ json: { message: "Posted." } });
      },
      { times: 1 },
    );
    const pending = page.waitForRequest("**/api/reviews/decision");
    await action("Send request");
    await pending;
    await page.evaluate(() => (location.hash = "runs"));
    await page.getByRole("heading", { level: 1, name: "Runs" }).waitFor();
    const received = page.waitForResponse("**/api/reviews/decision");
    finish();
    await received;
    await page.waitForLoadState("networkidle");
    assert.equal(new URL(page.url()).hash, "#runs");
    await page.getByRole("heading", { level: 1, name: "Runs" }).waitFor();

    // Back from Reviews returns to the workspace page that opened it.
    await page.goto(`${app.origin}/#runs`);
    await page.getByRole("heading", { level: 1, name: "Runs" }).waitFor();
    const titleStyle = () =>
      page.getByRole("heading", { level: 1 }).evaluate((element) => {
        const style = getComputedStyle(element);
        return [
          style.fontFamily,
          style.fontWeight,
          style.fontSize,
          style.letterSpacing,
        ];
      });
    const runsTitle = await titleStyle();
    await page.locator("#reviews-nav").click();
    await page.waitForURL(/\/reviews\//);
    await page.getByRole("heading", { level: 1, name: "Reviews" }).waitFor();
    assert.deepEqual(await titleStyle(), runsTitle);
    await page.goBack();
    await page.waitForURL(/\/#runs$/);
    await page
      .getByRole("heading", { level: 1, name: "Runs" })
      .waitFor({ timeout: 5000 });
    await page.goto(`${app.origin}/reviews/${headingRepository}/pull/1`);
    await page.locator('[data-recording-ready="true"]').waitFor();
    await page
      .locator(".image-surface img")
      .first()
      .evaluate((image: HTMLImageElement) => image.decode());
    await page.getByRole("tab", { name: "Before", exact: true }).click();
    await page.getByRole("tab", { name: "Both", exact: true }).click();
    assert.equal(await page.locator(".image-surface img").count(), 2);
    await capture("image-review");
    const checkImageActions = async (view: Page) => {
      assert.equal(
        await view.locator(".comparison-toolbar, .change-outline").count(),
        0,
      );
      const offset = await view
        .locator(".review-navigation")
        .evaluate(
          (nav) =>
            nav.getBoundingClientRect().top -
            nav.closest(".review-actions")!.getBoundingClientRect().top,
        );
      assert.ok(
        offset <= 1,
        `Empty space above review navigation: ${offset}px`,
      );
    };
    await checkImageActions(page);
    const closeQueue = page.getByRole("button", {
      name: "Close queue",
      exact: true,
    });
    const queueHelp = page.getByRole("tooltip", {
      name: "Close queue",
      exact: true,
    });
    await closeQueue.hover();
    await queueHelp.waitFor();
    assert.equal(
      await queueHelp.evaluate((help) => help.parentElement === document.body),
      true,
    );
    await page.mouse.move(0, 0);
    // With classic scrollbars, the header menu's tooltip must not push the
    // page into overflow and flicker it.
    const scrollbars = await launchWithScrollbars();
    try {
      const desktop = await scrollbars.newPage({
        viewport: { width: 1440, height: 900 },
      });
      await desktop.goto(`${app.origin}/reviews/${headingRepository}/pull/1`);
      await desktop.locator('[data-recording-ready="true"]').waitFor();
      const frames = await assertSteadyHover(
        desktop.getByRole("button", {
          name: "More review actions",
          exact: true,
        }),
      );
      await desktop
        .getByRole("tooltip", { name: "More review actions" })
        .waitFor({ state: "visible" });
      await desktop.screenshot({ path: `${output}/more-actions-hover.png` });
      receipts.push({ state: "more-actions-hover", frames });
    } finally {
      await scrollbars.close();
    }
    // Wipe overlays the screenshots in one frame with a divider to drag.
    await page.getByRole("tab", { name: "Wipe", exact: true }).click();
    const wipe = page.getByRole("slider", { name: "Wipe position" });
    await wipe.waitFor();
    assert.equal(await wipe.getAttribute("aria-valuenow"), "50");
    const frames = await page
      .locator(".recordings .recording-surface")
      .evaluateAll((items) =>
        items.map((item) => JSON.stringify(item.getBoundingClientRect())),
      );
    assert.equal(frames.length, 2);
    assert.equal(frames[0], frames[1], "Wipe stacks both screenshots");
    const box = (await wipe.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 4, box.y + box.height / 2, {
      steps: 4,
    });
    await page.mouse.up();
    assert.equal(await wipe.getAttribute("aria-valuenow"), "25");
    // The after screenshot is cut where the divider sits.
    await page.waitForFunction(
      () =>
        getComputedStyle(
          document.querySelector(
            ".recording-panel:nth-child(2) .image-evidence",
          )!,
        ).clipPath === "inset(0px 0px 0px 25%)",
    );
    await wipe.focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await wipe.getAttribute("aria-valuenow"), "30");
    assert.equal(
      new URL(page.url()).pathname,
      `/reviews/${headingRepository}/pull/1`,
      "Arrow keys move the divider, not the review queue",
    );
    await capture("image-wipe");
    const phone = await browser.newPage({
      viewport: { width: 430, height: 740 },
      hasTouch: true,
      isMobile: true,
      reducedMotion: "reduce",
    });
    phone.on("pageerror", (error) => errors.push(error.message));
    await phone.goto(`${app.origin}/reviews/${headingRepository}/pull/1`);
    await phone.locator('[data-recording-ready="true"]').waitFor();
    await phone.getByRole("tab", { name: "Wipe", exact: true }).click();
    await phone.getByRole("slider", { name: "Wipe position" }).waitFor();
    const phoneReport = await checkPage(phone, policy);
    assert.deepEqual(phoneReport.findings, [], "image-wipe-phone");
    await phone.screenshot({ path: `${output}/image-wipe-phone.png` });
    receipts.push({ state: "image-wipe-phone", report: phoneReport });
    await phone.close();
    if (
      await page
        .getByRole("button", { name: "Close description", exact: true })
        .isVisible()
    )
      await action("Close description");
    await action("Description");
    await page.locator(".description-panel").waitFor();
    assert.ok((await closeArea(page, "Close description")).offTitle <= 1.5);
    await action("Close description");
    await focusIsOn(page, "Description");
    // The repository menu closes by its X, by click or by Enter, and by Escape.
    const repositories = page.getByRole("button", {
      name: /^Choose repository/,
    });
    const closeMenu = page.getByRole("button", {
      name: "Close repository menu",
      exact: true,
    });
    for (const close of [
      () => closeMenu.click(),
      async () => {
        await closeMenu.focus();
        await page.keyboard.press("Enter");
      },
      () => page.keyboard.press("Escape"),
    ]) {
      await repositories.click();
      await closeMenu.waitFor();
      await close();
      await closeMenu.waitFor({ state: "hidden" });
      await focusIsOn(page, "Choose repository");
    }
    const openDetails = async (on: Page) => {
      await on
        .getByRole("button", { name: "More review actions", exact: true })
        .click();
      await on
        .getByRole("menuitem", { name: "Pull request details", exact: true })
        .click();
      await on.locator(".review-details-panel").waitFor();
      // The page is inert, and answers to no finger, until the menu is gone.
      await on.waitForFunction(
        () =>
          !document.querySelector(".review-details-panel")!.closest("[inert]"),
      );
    };
    await openDetails(page);
    assert.ok(
      (await closeArea(page, "Close Pull request details")).offTitle <= 1.5,
    );
    await action("Close Pull request details");
    await page.locator(".review-details-panel").waitFor({ state: "detached" });
    await focusIsOn(page, "More review actions");
    // The queue can be open already. It is left as it was.
    const queue = page.locator("aside.review-queue");
    const queueWasOpen = await queue.isVisible();
    if (!queueWasOpen) await action("Toggle review queue");
    await queue.waitFor();
    assert.ok((await closeArea(page, "Close queue")).offTitle <= 1.5);
    await action("Close queue");
    await queue.waitFor({ state: "detached" });
    await focusIsOn(page, "Toggle review queue");
    if (queueWasOpen) await action("Toggle review queue");
    // On a phone the X looks small and answers to a finger's width.
    const tablet = await browser.newPage({
      viewport: { width: 820, height: 980 },
      hasTouch: true,
      reducedMotion: "reduce",
    });
    await tablet.goto(`${app.origin}/reviews/${headingRepository}/pull/1`);
    await tablet.locator('[data-recording-ready="true"]').waitFor();
    for (const label of [
      "Toggle review queue",
      "More review actions",
      "Description",
      "Previous review",
      "Next review",
      "Request changes",
      "Merge to main",
      "Choose repository: " + headingRepository,
    ]) {
      const control = tablet.getByRole("button", { name: label, exact: true });
      const box = await control.boundingBox();
      assert(box && box.width >= 44 && box.height >= 44, label);
    }
    for (const name of ["Before", "After", "Both", "Wipe"]) {
      const box = await tablet
        .getByRole("tab", { name, exact: true })
        .boundingBox();
      assert(box && box.width >= 44 && box.height >= 44, name);
    }
    await tablet.getByRole("button", { name: "More review actions" }).click();
    const details = tablet.getByRole("menuitem", {
      name: "Pull request details",
    });
    await details.waitFor();
    assert(
      (await details.evaluate((row) => (row as HTMLElement).offsetHeight)) >=
        44,
    );
    await tablet.keyboard.press("Escape");
    await details.waitFor({ state: "hidden" });
    const lastEntry = tablet.locator(".review-queue-entry").last();
    await lastEntry.evaluate((element) =>
      element.scrollIntoView({ block: "end" }),
    );
    const bottomMenu = tablet.getByRole("navigation", {
      name: "Mobile navigation",
    });
    const entryBox = await lastEntry.boundingBox();
    const menuBox = await bottomMenu.boundingBox();
    assert(
      entryBox && menuBox && entryBox.y + entryBox.height <= menuBox.y + 1,
      JSON.stringify({ entryBox, menuBox }),
    );
    const close = await closeArea(tablet, "Close queue");
    assert(close.width >= 44 && close.height >= 44);
    await tablet.close();
    const small = await browser.newPage({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      reducedMotion: "reduce",
    });
    small.on("pageerror", (error) => errors.push(error.message));
    await small.goto(`${app.origin}/reviews/${headingRepository}/pull/1`);
    await small.locator('[data-recording-ready="true"]').waitFor();
    await checkImageActions(small);
    await small.getByRole("button", { name: "Toggle review queue" }).click();
    const phoneLast = small
      .locator("#review-queue-dialog .review-queue-entry")
      .last();
    await phoneLast.evaluate((row) => row.scrollIntoView({ block: "end" }));
    assert(
      await phoneLast.evaluate((row) => {
        const box = row.getBoundingClientRect();
        return (
          box.bottom <= innerHeight &&
          row.contains(
            document.elementFromPoint(box.x + box.width / 2, box.bottom - 2),
          )
        );
      }),
    );
    await small.keyboard.press("Escape");
    await phoneLast.waitFor({ state: "hidden" });
    for (const [name, open] of [
      [
        "Close description",
        () =>
          small
            .getByRole("button", { name: "Description", exact: true })
            .click(),
      ],
      ["Close Pull request details", () => openDetails(small)],
      [
        "Close repository menu",
        async () => {
          await small
            .getByRole("button", { name: /^Choose repository/ })
            .click();
          // The menu scales up from 90%, including the X's touch area.
          await small.waitForFunction(() => {
            const menu = document.querySelector(".review-source-menu");
            return menu && getComputedStyle(menu).scale === "none";
          });
        },
      ],
    ] as const) {
      await open();
      const area = await closeArea(small, name);
      receipts.push({ state: "phone-close-area", name, ...area });
      assert.ok(
        area.square.every((side) => side <= 32),
        `${name}: ${area.square}`,
      );
      assert.ok(
        area.width >= 43 && area.height >= 43,
        `${name}: ${area.width} by ${area.height}px`,
      );
      if (name === "Close description") {
        // The panel has the focus, so Tab goes to its X. The help beside the X
        // must be whole, not cut off by the panel or the screen.
        await small.waitForFunction(() =>
          document.activeElement?.matches(".description-panel"),
        );
        await small.keyboard.press("Tab");
        await focusIsOn(small, name);
        const help = small
          .getByRole("tooltip", { name, exact: true })
          .filter({ visible: true });
        await help.waitFor();
        assert.equal(
          await help.evaluate((element) => {
            const box = element.getBoundingClientRect();
            return (
              !element.closest(".description-panel") &&
              box.left >= 0 &&
              box.top >= 0 &&
              box.right <= innerWidth &&
              box.bottom <= innerHeight
            );
          }),
          true,
          "The help of Close description is cut off.",
        );
      }
      await small.getByRole("button", { name, exact: true }).click();
      await small
        .getByRole("button", { name, exact: true })
        .waitFor({ state: "hidden" });
    }
    await small.close();
    await action("Next review");
    await page.waitForURL(`**/reviews/${headingRepository}/pull/2`);
    // Recordings have no Wipe view, so a chosen Wipe shows Both.
    await page.locator('[data-recording-ready="true"]').waitFor();
    assert.equal(
      await page.getByRole("tab", { name: "Wipe", exact: true }).count(),
      0,
    );
    assert.equal(
      await page
        .getByRole("tab", { name: "Both", exact: true })
        .getAttribute("aria-selected"),
      "true",
    );
    await page.getByRole("tab", { name: "After", exact: true }).click();
    assert.equal(
      await page.getByRole("button", { name: "Fullscreen" }).count(),
      0,
    );
    const recording = page.locator('video[aria-label="After fix recording"]');
    const checkPlayback = async () => {
      await action("Play video");
      await page.waitForFunction(() => {
        const video = document.querySelector<HTMLVideoElement>(
          'video[aria-label="After fix recording"]',
        );
        return video && !video.paused && video.currentTime > 0;
      });
      await action("Pause video");
      assert(
        await recording.evaluate((video: HTMLVideoElement) => video.paused),
      );
    };
    await action("Recording view");
    await page.getByRole("group", { name: "Zoom controls" }).waitFor();
    assert.equal(
      await page
        .getByRole("button", { name: /Show (full recording|change area)/ })
        .count(),
      0,
    );
    await page.keyboard.press("Escape");
    await checkPlayback();
    await page.getByRole("heading", { level: 1 }).click();
    await page.keyboard.press("ArrowRight");
    await page.waitForURL(`**/reviews/${headingRepository}/pull/3`);
    await page.locator('[data-recording-ready="true"]').waitFor();
    const width = () =>
      recording.evaluate((video) => video.getBoundingClientRect().width);
    const cropped = await width();
    await action("Recording view");
    await action("Show full recording");
    const full = await width();
    assert(cropped > full);
    await action("Show change area");
    assert.equal(await width(), cropped);
    await page.keyboard.press("Escape");
    await checkPlayback();
    await page.getByRole("heading", { level: 1 }).click();
    await page.keyboard.press("ArrowLeft");
    await page.waitForURL(`**/reviews/${headingRepository}/pull/2`);
    await action("Request changes");
    await page
      .getByLabel("What should change?")
      .fill("Keep the active palette selected.");
    await action("Send request");
    await page
      .getByText("Posted change request on pull request #2.", { exact: true })
      .waitFor();
    assert(
      calls.some(
        (call) =>
          call.path.endsWith("/comments") &&
          call.body.body.includes("Keep the active palette selected."),
      ),
    );
    await action("Next review");
    assert(
      await page
        .getByRole("button", { name: "Merge to main", exact: true })
        .isDisabled(),
    );
    await action("Next review");
    // A theme change while the queue refreshes keeps the next review open.
    let releaseQueue = () => {};
    const delayed = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    await page.route(
      "**/api/reviews/search",
      async (route) => {
        const response = await route.fetch();
        await page.evaluate(() => {
          const url = new URL(location.href);
          url.searchParams.set(
            "mode",
            document.documentElement.dataset.mode === "dark" ? "light" : "dark",
          );
          history.replaceState(null, "", url);
          dispatchEvent(new PopStateEvent("popstate"));
        });
        await delayed;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const refreshed = page.waitForResponse("**/api/reviews/search");
    await action("Merge to main");
    await page.getByRole("dialog").waitFor();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Merge to main", exact: true })
      .click();
    await page
      .getByText("Merged pull request #4 to main.", { exact: true })
      .waitFor();
    const merges = calls.filter((call) => call.path.endsWith("/merge"));
    assert.equal(merges.length, 1);
    assert.equal(merges[0].body.sha, sha);
    await page.waitForURL((url) => url.searchParams.has("mode"));
    assert.equal(
      new URL(page.url()).pathname,
      "/reviews/" + headingRepository + "/pull/4",
    );
    releaseQueue();
    await refreshed;
    await page.waitForURL("**/reviews/" + headingRepository + "/pull/1");
    assert.equal(
      new URL(page.url()).pathname,
      "/reviews/" + headingRepository + "/pull/1",
    );
    await capture("merged-reviewed-commit");
    fail = true;
    await action("More review actions");
    await page
      .getByRole("menuitem", { name: "Refresh queue", exact: true })
      .click();
    await page
      .getByRole("heading", { name: "Could not load GitHub" })
      .waitFor();
    fail = false;
    await action("Try again");
    await page.locator('[data-recording-ready="true"]').waitFor();
    assert.equal(
      new URL(page.url()).pathname,
      `/reviews/${headingRepository}/pull/1`,
    );
    await capture("read-recovered");
    assert.deepEqual(errors, []);
    await writeFile(
      `${output}/receipt.json`,
      JSON.stringify(
        {
          passed: true,
          command:
            "node --import ./test/offline-openai.ts test/review-browser.ts",
          synthetic: true,
          paidCalls: 0,
          mergeSha: sha,
          receipts,
        },
        null,
        2,
      ),
    );
  }
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
