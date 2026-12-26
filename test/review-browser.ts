import { copyMediaFixture } from "./media-fixture.ts";
import { checkPage } from "./ui-audit.ts";
import { assertSteadyHover, launchWithScrollbars } from "./steady-hover.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { chromium } from "playwright";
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
        kind: i === 1 ? "video" : "image",
        before:
          "https://media.example.test/before." + (i === 1 ? "mp4" : "png"),
        after: "https://media.example.test/after." + (i === 1 ? "mp4" : "png"),
        summary:
          "Choose a saved palette. Removal has its own action so it is harder to select by mistake.",
        steps: ["Open saved palettes", "Open the palette actions"],
        ...(i === 1 ? {} : { focus }),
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
  if (url.pathname.startsWith("/api/reviews")) {
    try {
      let body: any = {};
      if (req.method === "POST") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        body = JSON.parse(Buffer.concat(chunks).toString());
      }
      if (fail) throw new Error("Reconnect GitHub in Settings.");
      let result: any;
      if (url.pathname === "/api/reviews")
        result = {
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
const browser = cliOnly ? null : await chromium.launch();
const receipts: unknown[] = [];
try {
  if (cliOnly) {
    const artifact = "artifacts/reviews/lintapple.json";
    await rm(artifact, { force: true });
    // This independent contracts check must use the actual CLI and interaction
    // policy. It does not repeat the functional browser journey below.
    const result = await promisify(execFile)(
      "bun",
      [
        "run",
        "--silent",
        "lint:ui",
        "--ready",
        "[data-review-ready]",
        "--interactions",
        "test/review-tooltip-interactions.json",
        "--json",
      ],
      {
        env: { ...process.env, LUX_UI_URL: app.origin + "/#reviews" },
        timeout: 180000,
        maxBuffer: 2e6,
      },
    );
    const report = JSON.parse(result.stdout);
    assert(
      report.runs?.length > 0,
      "The Lintapple CLI must inspect the review page.",
    );
    await writeFile(artifact, result.stdout);
    assert.deepEqual(
      report.findings,
      [],
      "The review CLI found UI policy violations.",
    );
    console.log("Review UI command check passed.");
  } else {
    const page = await browser!.newPage({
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
    await page.locator("#reviews-nav").click();
    await page.waitForURL(/\/reviews\//);
    await page.getByRole("heading", { level: 1, name: "Reviews" }).waitFor();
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
    const phone = await browser!.newPage({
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
    await action("Close description");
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
    await action("Play video");
    await page.waitForFunction(() =>
      [...document.querySelectorAll("video[aria-label]")].some(
        (video) => !(video as HTMLVideoElement).paused,
      ),
    );
    await action("Pause video");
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
  await browser?.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
