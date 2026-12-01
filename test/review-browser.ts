import { caseValues } from "../scripts/test-cases.mjs";
import { checkPage, profileUi } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium, type Route } from "playwright";
import { createLux } from "./local-server.ts";
import { listReviews, decideReview } from "../src/reviews.ts";
const options = new Set([
  "--heading-only",
  "--tooltips-only",
  "--record-findings",
  "--cli-only",
  "--fullscreen-only",
  "--desktop",
  "--source-only",
  "--connection-only",
]);
for (const option of process.argv.slice(2))
  assert(options.has(option), `Unknown review browser option: ${option}`);
const directory = await mkdtemp(join(tmpdir(), "lux-reviews-"));
const output = "artifacts/reviews/ui";
const measure = profileUi(
  process.argv.includes("--cli-only") ? join(output, "cli") : output,
);
const headingOnly = process.argv.includes("--heading-only");
const tooltipsOnly = process.argv.includes("--tooltips-only");
const recordFindings = process.argv.includes("--record-findings");
const cliOnly = process.argv.includes("--cli-only");
const fullscreenOnly = process.argv.includes("--fullscreen-only");
const longTitle =
  "Keep the latest theme when an earlier paste loads slowly, even when several downloads finish in a different order";
const headingRepository = headingOnly
  ? "an-organization-with-a-very-long-account-name/hexmix"
  : "gholtzap/hexmix";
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
execFileSync("ffmpeg", [
  "-hide_banner",
  "-loglevel",
  "error",
  "-f",
  "lavfi",
  "-i",
  "color=c=0x28485a:s=640x400:d=2",
  "-pix_fmt",
  "yuv420p",
  "-y",
  join(directory, "clip.mp4"),
]);
execFileSync("ffmpeg", [
  "-hide_banner",
  "-loglevel",
  "error",
  "-f",
  "lavfi",
  "-i",
  "color=c=0x28485a:s=640x400",
  "-frames:v",
  "1",
  "-y",
  join(directory, "image.png"),
]);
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
let browser = cliOnly
  ? null
  : await chromium.launch(
      process.platform === "darwin" ? { channel: "chrome" } : {},
    );
const reports: any[] = [];
try {
  for (const width of caseValues(
    "width",
    cliOnly ? [] : process.argv.includes("--desktop") ? [1440] : [390, 1440],
  ))
    for (const theme of caseValues("theme", ["light", "dark"] as const)) {
      reset();
      if (headingOnly) pulls[0].title = longTitle;
      empty = false;
      fail = false;
      connected = true;
      mediaFailed = false;
      const context = await browser!.newContext({
        viewport: { width, height: 1000 },
        colorScheme: theme,
        hasTouch: width === 390,
        permissions: ["clipboard-read", "clipboard-write"],
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const headerAction = async (name: string) => {
        await page
          .getByRole("button", { name: "More review actions", exact: true })
          .click();
        await page.getByRole("menuitem", { name, exact: true }).click();
        await page.getByRole("menu").waitFor({ state: "hidden" });
      };
      const audit = async (state: string, preserveReveal = false) => {
        if (!preserveReveal) {
          if (state.startsWith("repository-")) {
            await page
              .getByRole("searchbox", {
                name: "Search repositories",
                exact: true,
              })
              .click();
          } else if (state !== "mobile-navigation") {
            const modal = page.getByRole("dialog");
            await (
              (await modal.count())
                ? modal.getByRole("heading").first()
                : page.getByRole("heading", { level: 1 })
            ).click();
          }
          await page.mouse.move(0, 0);
        }
        await page.waitForFunction(async () => {
          await new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          );
          return document
            .getAnimations()
            .filter((a) => a.effect?.getTiming().iterations !== Infinity)
            .every((a) => a.playState === "finished");
        });
        const report = await measure("audit", () => checkPage(page, policy));
        // The fallback fullscreen layer overlaps the ordinary page. Retain the
        // checker's finding and prove the title's opaque, unobstructed colors.
        const titleFindings = state.startsWith("fullscreen-fallback")
          ? await page.evaluate(
              (findings) =>
                findings.filter(
                  (finding: {
                    rule: string;
                    status?: string;
                    selector: string;
                  }) =>
                    finding.rule === "text-contrast" &&
                    finding.status === "unresolved" &&
                    document
                      .querySelector(finding.selector)
                      ?.closest(".review-title"),
                ),
              report.findings,
            )
          : [];
        const contrastProof = await reviewUnmeasuredContrast(
          page,
          titleFindings,
        );
        const reviewed = new Set(contrastProof.map((item) => item.selector));
        const remaining = report.findings.filter(
          (finding) => !reviewed.has(finding.selector),
        );
        reports.push({ width, theme, state, ...report, contrastProof });
        await writeFile(
          `${output}/${width}-${theme}-${state}.json`,
          JSON.stringify(report, null, 2),
        );
        await measure("screenshot", () =>
          page.screenshot({
            path: `${output}/${width}-${theme}-${state}.png`,
            fullPage: true,
          }),
        );
        if (!headingOnly && !tooltipsOnly && !recordFindings)
          assert.deepEqual(
            remaining,
            [],
            `${width} ${state}: ${JSON.stringify(remaining)}`,
          );
      };
      if (!headingOnly && !tooltipsOnly) {
        const waiters: ((route: Route) => void)[] = [];
        let connectionCalls = 0;
        let navigations = 0;
        const countNavigation = (request: import("playwright").Request) => {
          if (request.isNavigationRequest()) navigations++;
        };
        page.on("request", countNavigation);
        const nextConnection = () =>
          new Promise<Route>((resolve, reject) => {
            const timeout = setTimeout(
              () => reject(new Error("Expected a GitHub connection request")),
              15000,
            );
            waiters.push((route) => {
              clearTimeout(timeout);
              resolve(route);
            });
          });
        await page.route("**/api/reviews", (route) => {
          connectionCalls++;
          assert(
            waiters.length,
            "Connection reads must be explicitly requested",
          );
          waiters.shift()!(route);
        });
        const directUrl = `${app.origin}/reviews/${headingRepository}/pull/2`;
        const initial = nextConnection();
        await page.goto(directUrl);
        let pending = await initial;
        const loading = page.getByRole("status").filter({
          hasText: "Loading GitHub connections…",
        });
        await loading.waitFor();
        const titleBox = (await page
          .locator(".review-source h1")
          .boundingBox())!;
        const loadingBox = (await loading.boundingBox())!;
        assert.equal(loadingBox.x, titleBox.x);
        assert.equal(loadingBox.y - titleBox.y - titleBox.height, 8);
        await audit("connection-loading");
        const navigationCount = navigations;
        for (let attempt = 0; attempt < 2; attempt++) {
          await pending.fulfill({
            status: 503,
            json: { error: "GitHub connection is unavailable." },
          });
          await page
            .getByRole("alert")
            .filter({
              hasText: "GitHub connection is unavailable.",
            })
            .waitFor();
          assert.equal(await loading.count(), 0);
          await audit(`connection-error-${attempt}`);
          const next = nextConnection();
          const retry = page.getByRole("button", {
            name: "Try again",
            exact: true,
          });
          if (attempt === 1)
            await retry.evaluate((element: HTMLButtonElement) => {
              element.click();
              element.click();
            });
          else if (width === 390) await retry.tap();
          else {
            await retry.focus();
            await page.keyboard.press("Enter");
          }
          pending = await next;
          await loading.waitFor();
          assert.equal(await page.getByRole("alert").count(), 0);
          assert.equal(await retry.count(), 0);
          assert.equal(connectionCalls, attempt + 2);
          assert.equal(navigations, navigationCount);
          assert.equal(page.url(), directUrl);
          await audit(`connection-retrying-${attempt}`);
        }
        await pending.fulfill({
          json: {
            configured: true,
            installations: [
              {
                installation_id: 42,
                account_login: headingRepository.split("/")[0],
              },
            ],
          },
        });
        await page.locator('[data-recording-ready="true"]').waitFor();
        assert.equal(page.url(), directUrl);
        assert.equal(connectionCalls, 3);
        assert.equal(navigations, navigationCount);
        await audit("connection-recovered");
        await page.unroute("**/api/reviews");
        page.off("request", countNavigation);
        if (process.argv.includes("--connection-only")) {
          connected = false;
          await page.reload();
          await page
            .getByRole("heading", { name: "Connect a repository" })
            .waitFor();
          await audit("connection-unconnected");
          await context.close();
          continue;
        }
        const reviewUrl = (number: number) =>
          `${app.origin}/reviews/${headingRepository}/pull/${number}`;
        for (const fallback of [false, true]) {
          await page.goto(reviewUrl(2));
          await page.locator('[data-recording-ready="true"]').waitFor();
          await page
            .getByRole("button", { name: "Close description", exact: true })
            .click();
          if (fallback)
            await page.evaluate(() => {
              Element.prototype.requestFullscreen = async () => {
                throw new Error("Fullscreen is unavailable");
              };
            });
          await page
            .getByRole("button", { name: "Fullscreen", exact: true })
            .click();
          const session = page.locator(".review-session");
          await page.waitForFunction(
            (fallback) =>
              fallback
                ? document.querySelector(
                    '.review-session[data-expanded="true"]',
                  )
                : document.fullscreenElement?.matches(".review-session"),
            fallback,
          );
          await page
            .getByRole("button", { name: "Toggle review queue", exact: true })
            .click();
          if (width > 760)
            await page
              .getByRole("button", { name: "Toggle review queue", exact: true })
              .click();
          await page
            .locator('.review-queue-entry[aria-current="true"]')
            .waitFor();
          await audit(
            `fullscreen-${fallback ? "fallback" : "native"}-queue`,
            true,
          );
          await page.locator(".review-queue-entry").first().click();
          await page.waitForURL(reviewUrl(1));
          await session.locator(".review-title h2").focus();
          await page.keyboard.press("ArrowLeft");
          assert.equal(page.url(), reviewUrl(1));
          await page.keyboard.press("ArrowRight");
          await page.waitForURL(reviewUrl(2));
          await page.locator('[data-recording-ready="true"]').waitFor();
          await page.getByRole("slider").press("ArrowRight");
          assert.equal(page.url(), reviewUrl(2));
          const viewport = page.locator(".video-window:visible").first();
          await viewport.click();
          await page.waitForFunction(() =>
            [...document.querySelectorAll("video")].some(
              (video) => !video.paused,
            ),
          );
          await viewport.press("ArrowRight");
          await page.waitForURL(reviewUrl(3));
          await session.locator(".review-title h2").focus();
          await page.keyboard.press("ArrowLeft");
          await page.waitForURL(reviewUrl(2));
          await page.locator('[data-recording-ready="true"]').waitFor();
          await page
            .getByRole("button", { name: "More review actions", exact: true })
            .click();
          await page.getByRole("menu").waitFor();
          await page.keyboard.press("ArrowLeft");
          assert.equal(page.url(), reviewUrl(2));
          await audit(
            `fullscreen-${fallback ? "fallback" : "native"}-menu`,
            true,
          );
          await page.keyboard.press("Escape");
          await page.getByRole("menu").waitFor({ state: "hidden" });
          await page
            .getByRole("button", { name: "Request changes", exact: true })
            .click();
          await page
            .getByRole("textbox", { name: "What should change?", exact: true })
            .fill("Keep both recordings visible.");
          await page.keyboard.press("ArrowLeft");
          assert.equal(page.url(), reviewUrl(2));
          await audit(
            `fullscreen-${fallback ? "fallback" : "native"}-feedback`,
            true,
          );
          await page
            .getByRole("button", { name: "Cancel", exact: true })
            .click();
          await session.locator(".review-title h2").focus();
          await page.keyboard.press("ArrowLeft");
          await page.waitForURL(reviewUrl(1));
          await session.focus();
          await page.mouse.move(0, 0);
          await audit(
            `fullscreen-${fallback ? "fallback" : "native"}-navigation`,
            true,
          );
          assert.equal(
            await session.getAttribute("data-expanded"),
            String(fallback),
          );
          assert.equal(
            await page.evaluate(() => !!document.fullscreenElement),
            !fallback,
          );
          if (fallback) {
            await session.focus();
            await page.keyboard.press("Escape");
          } else
            await page
              .getByRole("button", { name: "Exit fullscreen", exact: true })
              .click();
          await page.waitForFunction(
            () =>
              !document.fullscreenElement &&
              !document.querySelector('.review-session[data-expanded="true"]'),
          );
        }
        if (fullscreenOnly) {
          await context.close();
          continue;
        }
      }
      if (!headingOnly && !tooltipsOnly) {
        const reviewUrl = (number: number) =>
          `${app.origin}/reviews/${headingRepository}/pull/${number}`;
        paged = true;
        await page.goto(reviewUrl(20));
        await page
          .getByRole("heading", {
            name: "Keep the latest selected palette 20",
            exact: true,
          })
          .waitFor();
        if (width < 761)
          await page
            .getByRole("button", { name: "Toggle review queue", exact: true })
            .click();
        await page
          .getByRole("button", { name: "Load more PRs", exact: true })
          .click();
        await page
          .getByRole("button", { name: "Load more PRs", exact: true })
          .waitFor({ state: "hidden" });
        assert.deepEqual(
          await page
            .locator(".review-queue-entry")
            .evaluateAll((nodes) =>
              nodes.map((node) =>
                Number(node.textContent!.match(/PR #(\d+)/)![1]),
              ),
            ),
          Array.from({ length: 20 }, (_, i) => i + 1),
        );
        assert.equal(page.url(), reviewUrl(20));
        await audit("chronological-pagination");
        paged = false;
        offPage = true;
        await page.goto(reviewUrl(2));
        await page
          .getByRole("heading", {
            name: "Keep the latest selected palette 2",
            exact: true,
          })
          .waitFor();
        assert.equal(page.url(), reviewUrl(2));
        await audit("direct-review");
        await page
          .getByRole("button", { name: "Next review", exact: true })
          .click();
        await page.waitForURL(reviewUrl(3));
        await page.goBack();
        await page
          .getByRole("heading", {
            name: "Keep the latest selected palette 2",
            exact: true,
          })
          .waitFor();
        await page.goForward();
        await page
          .getByRole("heading", {
            name: "Keep the latest selected palette 3",
            exact: true,
          })
          .waitFor();
        await page.reload();
        await page
          .getByRole("heading", {
            name: "Keep the latest selected palette 3",
            exact: true,
          })
          .waitFor();
        assert.equal(page.url(), reviewUrl(3));
        await audit("restored-review");
        await page.getByRole("button", { name: "Agents", exact: true }).click();
        await page
          .getByRole("heading", { name: "Agents", exact: true })
          .waitFor();
        assert.equal(new URL(page.url()).pathname, "/");
        await page.goBack();
        await page
          .getByRole("heading", {
            name: "Keep the latest selected palette 3",
            exact: true,
          })
          .waitFor();
        assert.equal(page.url(), reviewUrl(3));
        await page.goto(reviewUrl(9999));
        await page
          .getByRole("heading", { name: "Could not load GitHub", exact: true })
          .waitFor();
        assert.equal(page.url(), reviewUrl(9999));
        await audit("missing-direct-review");
        await page.goto(`${app.origin}/reviews/other-owner/other-repo/pull/2`);
        await page
          .getByRole("alert")
          .filter({ hasText: "Connect GitHub access for other-owner." })
          .waitFor();
        assert.equal(
          await page
            .getByRole("heading", {
              name: "Keep the latest selected palette 2",
              exact: true,
            })
            .count(),
          0,
        );
        await audit("missing-review-access");
        offPage = false;
      }
      await page.goto(app.origin + "/#agents");
      await page
        .getByRole("heading", { name: "Agents", exact: true })
        .waitFor();
      await page
        .getByRole("button", {
          name: width === 390 ? "Reviews" : "Review queue",
          exact: true,
        })
        .click();
      await page
        .getByRole("heading", {
          name: headingOnly
            ? longTitle
            : "Separate removal from saved-palette actions",
        })
        .waitFor();
      await page.locator('img[alt^="After fix"]').waitFor();
      assert.equal(
        await page
          .getByRole("tab", { name: "Both", exact: true })
          .getAttribute("aria-selected"),
        "true",
      );
      assert.equal(
        await page
          .getByRole("button", { name: "Description", exact: true })
          .getAttribute("aria-expanded"),
        "true",
      );
      await audit("default-review");
      await page
        .getByRole("button", { name: "Close description", exact: true })
        .click();
      await page.getByRole("tab", { name: "After", exact: true }).click();
      if (width > 760) {
        const queue = await page
          .locator(".review-body > .review-queue")
          .boundingBox();
        const comparison = await page
          .locator(".comparison-player")
          .boundingBox();
        assert(
          queue && comparison && queue.y >= comparison.y + comparison.height,
        );
        assert(
          Math.abs(
            queue.y + queue.height - (page.viewportSize()!.height - 16),
          ) <= 1,
          "The queue must use the space at the bottom of the window",
        );
        const entries = page.locator(".review-queue-entry");
        assert(
          (await entries.nth(1).boundingBox())!.x >
            (await entries.first().boundingBox())!.x,
        );
        await audit("bottom-queue");
        await page
          .getByRole("button", { name: "Close queue", exact: true })
          .click();
      }
      if (!headingOnly && !tooltipsOnly) {
        const reviewUrl = (number: number) =>
          `${app.origin}/reviews/${headingRepository}/pull/${number}`;
        const heading = page.locator(".review-title h2");
        await heading.focus();
        await page.keyboard.press("ArrowLeft");
        assert.equal(page.url(), reviewUrl(1));
        await page.keyboard.press("ArrowRight");
        await page.waitForURL(reviewUrl(2));
        await page.locator('[data-recording-ready="true"]').waitFor();
        assert(
          await heading.evaluate(
            (element) => element === document.activeElement,
          ),
        );
        for (const modifier of [
          "altKey",
          "ctrlKey",
          "metaKey",
          "shiftKey",
          "repeat",
          "isComposing",
        ])
          await heading.dispatchEvent("keydown", {
            key: "ArrowRight",
            [modifier]: true,
          });
        assert.equal(page.url(), reviewUrl(2));
        for (const [label, key, hint] of [
          ["Previous review", "ArrowLeft", "Left arrow"],
          ["Next review", "ArrowRight", "Right arrow"],
        ]) {
          const button = page.getByRole("button", { name: label, exact: true });
          assert.equal(await button.getAttribute("aria-keyshortcuts"), key);
          await button.focus();
          const tooltip = page.getByRole("tooltip", {
            name: `${label} (${hint})`,
            exact: true,
          });
          await tooltip.waitFor();
          await audit(`keyboard-${key}-tooltip`, true);
          const bounds = (await tooltip.boundingBox())!;
          const panel = (await page.locator(".review-main").boundingBox())!;
          assert(
            bounds.x >= panel.x &&
              bounds.x + bounds.width <= panel.x + panel.width,
          );
        }
        const slider = page.getByRole("slider");
        await slider.press("Home");
        await slider.press("ArrowRight");
        assert.equal(page.url(), reviewUrl(2));
        await page.getByRole("tab", { name: "Before", exact: true }).focus();
        await page.keyboard.press("ArrowRight");
        assert.equal(page.url(), reviewUrl(2));
        for (const [key, destination] of [
          ["ArrowLeft", 1],
          ["ArrowRight", 3],
        ] as const) {
          const viewport = page.locator(".video-window:visible").first();
          await viewport.click();
          await page.waitForFunction(() =>
            [...document.querySelectorAll("video")].some(
              (video) => !video.paused,
            ),
          );
          await viewport.press(key);
          await page.waitForURL(reviewUrl(destination));
          await heading.focus();
          await page.keyboard.press(
            key === "ArrowLeft" ? "ArrowRight" : "ArrowLeft",
          );
          await page.waitForURL(reviewUrl(2));
          await page.locator('[data-recording-ready="true"]').waitFor();
        }
        await audit("keyboard-video-navigation");
        await page
          .getByRole("button", { name: "Request changes", exact: true })
          .click();
        const feedback = page.getByRole("textbox", {
          name: "What should change?",
          exact: true,
        });
        await feedback.fill("Keep both recordings visible.");
        await feedback.press("Home");
        await feedback.press("ArrowRight");
        assert.equal(
          await feedback.evaluate(
            (element: HTMLTextAreaElement) => element.selectionStart,
          ),
          1,
        );
        await page
          .locator("body")
          .dispatchEvent("keydown", { key: "ArrowRight" });
        assert.equal(page.url(), reviewUrl(2));
        await audit("keyboard-feedback");
        await page.getByRole("button", { name: "Cancel", exact: true }).click();
        await page
          .getByRole("button", { name: "More review actions", exact: true })
          .click();
        await page.getByRole("menu").waitFor();
        await page.keyboard.press("ArrowLeft");
        assert.equal(page.url(), reviewUrl(2));
        await page.keyboard.press("Escape");
        await page.getByRole("menu").waitFor({ state: "hidden" });
        await page
          .getByRole("button", { name: "Fullscreen", exact: true })
          .click();
        await page.waitForFunction(
          () =>
            !!document.fullscreenElement ||
            document
              .querySelector(".review-session")
              ?.getAttribute("data-expanded") === "true",
        );
        await heading.focus();
        await page.keyboard.press("ArrowLeft");
        await page.waitForURL(reviewUrl(1));
        await heading.focus();
        await page.keyboard.press("ArrowRight");
        await page.waitForURL(reviewUrl(2));
        await page
          .getByRole("button", { name: "Exit fullscreen", exact: true })
          .click();
        await page.waitForFunction(
          () =>
            !document.fullscreenElement &&
            document
              .querySelector(".review-session")
              ?.getAttribute("data-expanded") !== "true",
        );
        await heading.focus();
        await page.keyboard.press("ArrowLeft");
        await page.waitForURL(reviewUrl(1));
        if (width > 760) {
          await page
            .getByRole("button", { name: "Toggle review queue", exact: true })
            .click();
          await page.locator(".review-queue-entry").first().press("ArrowRight");
          await page.waitForURL(reviewUrl(2));
          const next = page.getByRole("button", {
            name: "Next review",
            exact: true,
          });
          assert(
            await next.evaluate(
              (element) => element === document.activeElement,
            ),
          );
          const bounds = (await next.boundingBox())!;
          const panel = (await page.locator(".review-main").boundingBox())!;
          assert(
            bounds.x >= panel.x &&
              bounds.x + bounds.width <= panel.x + panel.width,
          );
          assert(
            bounds.y >= panel.y &&
              bounds.y + bounds.height <= panel.y + panel.height,
          );
          await audit("keyboard-queue-focus", true);
          await next.press("ArrowLeft");
          await page.waitForURL(reviewUrl(1));
          await page
            .getByRole("button", { name: "Close queue", exact: true })
            .click();
        }
        await page.goto(reviewUrl(20));
        await page.locator('[data-review-ready="true"]').waitFor();
        await heading.focus();
        await page.keyboard.press("ArrowRight");
        assert.equal(page.url(), reviewUrl(20));
        await page.keyboard.press("ArrowLeft");
        await page.waitForURL(reviewUrl(19));
        await audit("keyboard-queue-navigation");
        await page.goto(reviewUrl(1));
        await page.locator('img[alt^="After fix"]').waitFor();
        await page
          .getByRole("button", { name: "Close description", exact: true })
          .click();
        await page.getByRole("tab", { name: "After", exact: true }).click();
        if (width > 760)
          await page
            .getByRole("button", { name: "Close queue", exact: true })
            .click();
      }
      {
        for (const name of [
          "Description",
          "More review actions",
          "Request changes",
          "Merge to main",
        ]) {
          const button = page.getByRole("button", { name, exact: true });
          if (["Request changes", "Merge to main"].includes(name))
            assert.equal((await button.innerText()).trim(), name);
          const tooltip = page
            .locator(".control-tooltip")
            .filter({ has: button })
            .getByRole("tooltip");
          for (const action of ["hover", "focus"] as const) {
            await page.mouse.move(0, 0);
            await button.blur();
            await button[action]();
            await tooltip.waitFor({ state: "visible" });
            await audit(
              `${name.toLowerCase().replaceAll(" ", "-")}-${action}`,
              true,
            );
            const bounds = await tooltip.boundingBox();
            assert(bounds);
            assert(
              bounds.x >= 0 && bounds.x + bounds.width <= width,
              `${name} leaves the viewport: ${JSON.stringify(bounds)}`,
            );
            if (["Request changes", "Merge to main"].includes(name)) {
              const panel = await page.locator(".review-session").boundingBox();
              assert(panel);
              assert(
                bounds.x >= panel.x &&
                  bounds.x + bounds.width <= panel.x + panel.width,
                `${name} is clipped by the review panel: ${JSON.stringify({ bounds, panel })}`,
              );
            }
            assert(
              await page.evaluate(
                () =>
                  document.documentElement.scrollWidth <= window.innerWidth + 1,
              ),
              "The tooltip causes horizontal page overflow",
            );
            await page.keyboard.press("Escape");
            await tooltip.waitFor({ state: "hidden" });
          }
          await button.blur();
        }
        if (tooltipsOnly) {
          await context.close();
          continue;
        }
      }
      assert.equal(
        await page
          .getByRole("button", { name: "Review help", exact: true })
          .count(),
        0,
      );
      if (headingOnly) {
        const title = page.locator(".review-title h2");
        const reference = page.locator(".review-reference a");
        const titleBox = await title.boundingBox();
        const referenceBox = await reference.boundingBox();
        assert(titleBox && referenceBox);
        if (width < 800) {
          for (const item of [title, reference])
            assert(
              await item
                .locator(".truncated-text-label")
                .evaluate(
                  (element) => element.scrollWidth <= element.clientWidth + 1,
                ),
            );
          assert(referenceBox.y >= titleBox.y + titleBox.height);
          await audit("heading-wrapped");
          await context.close();
          continue;
        }
        assert(
          Math.abs(
            titleBox.y +
              titleBox.height / 2 -
              (referenceBox.y + referenceBox.height / 2),
          ) < 2,
        );
        assert(titleBox.x + titleBox.width <= referenceBox.x);
        for (const item of [title, reference]) {
          const label = item.locator(".truncated-text-label");
          assert(await label.evaluate((el) => el.scrollWidth > el.clientWidth));
          const initial = await page.locator(".review-header").boundingBox();
          await item.hover();
          const full = item.locator(".truncated-text-full");
          await full.waitFor({ state: "visible" });
          assert.equal(await full.innerText(), await label.innerText());
          const expanded = await full.boundingBox();
          const controls = await page
            .locator(".review-header-controls")
            .boundingBox();
          assert(expanded && controls);
          if (width > 760) assert(expanded.x + expanded.width <= controls.x);
          else assert(expanded.y >= controls.y + controls.height);
          const colors = await full.evaluate((el) => ({
            text: getComputedStyle(el).color,
            label: getComputedStyle(
              el.parentElement!.querySelector(".truncated-text-label")!,
            ).color,
            background: getComputedStyle(el).backgroundColor,
            header: getComputedStyle(el.closest(".review-header")!)
              .backgroundColor,
          }));
          assert.equal(colors.text, colors.label);
          assert.equal(colors.background, colors.header);
          assert.deepEqual(
            await page.locator(".review-header").boundingBox(),
            initial,
          );
          await audit(
            item === title ? "heading-title-hover" : "heading-reference-hover",
            true,
          );
          await page.keyboard.press("Escape");
          await full.waitFor({ state: "hidden" });
          await page.mouse.move(0, 0);
          await item.focus();
          await full.waitFor({ state: "visible" });
          await audit(
            item === title ? "heading-title-focus" : "heading-reference-focus",
            true,
          );
          await page.keyboard.press("Escape");
          await full.waitFor({ state: "hidden" });
          await item.blur();
        }
        assert.equal(
          await reference.getAttribute("href"),
          `https://github.com/${headingRepository}/pull/1`,
        );
        await audit("heading-collapsed");
        await context.close();
        continue;
      }
      const repositoryButton = page.getByRole("button", {
        name: /^Choose repository:/,
      });
      assert(
        await page
          .getByRole("button", { name: "Description", exact: true })
          .evaluate((el) => !!el.closest(".review-header")),
      );
      assert(
        await page
          .getByRole("tab", { name: "After", exact: true })
          .evaluate((el) => !!el.closest(".review-header")),
      );
      const more = page.getByRole("button", {
        name: "More review actions",
        exact: true,
      });
      const primaryControls = await Promise.all([
        page
          .getByRole("button", { name: "Description", exact: true })
          .boundingBox(),
        page.getByRole("tab", { name: "After", exact: true }).boundingBox(),
        more.boundingBox(),
      ]);
      assert(
        primaryControls.every(
          (box) =>
            box &&
            Math.abs(
              box.y +
                box.height / 2 -
                (primaryControls[0]!.y + primaryControls[0]!.height / 2),
            ) < 3,
        ),
        "Primary review controls must share one row",
      );
      assert(
        await page
          .getByRole("button", { name: "Previous review", exact: true })
          .isDisabled(),
      );
      for (const name of ["Previous review", "Next review"]) {
        assert(
          await page
            .getByRole("button", { name, exact: true })
            .evaluate((el) => !!el.closest("footer.review-actions")),
        );
      }
      await more.click();
      await audit("more-menu", true);
      const menuBounds = await page.getByRole("menu").boundingBox();
      assert(
        menuBounds &&
          menuBounds.x >= 0 &&
          menuBounds.x + menuBounds.width <= width,
      );
      await page.keyboard.press("Escape");
      await page.getByRole("menu").waitFor({ state: "hidden" });
      assert(await more.evaluate((el) => document.activeElement === el));
      assert.equal(await repositoryButton.innerText(), "hexmix");
      assert.equal(
        await page.getByRole("link", { name: "Manage GitHub access" }).count(),
        0,
      );
      await repositoryButton.click();
      await page
        .getByRole("searchbox", { name: "Search repositories", exact: true })
        .fill("missing-repository");
      await page
        .getByText("No repositories match your search.", { exact: true })
        .waitFor();
      await audit("repository-search-empty");
      await page
        .getByRole("searchbox", { name: "Search repositories", exact: true })
        .fill("hex");
      await audit("repository-menu");
      await page
        .getByRole("searchbox", { name: "Search repositories", exact: true })
        .focus();
      await page.keyboard.press("Shift+Tab");
      assert(
        await page
          .getByRole("dialog", { name: "Choose repository", exact: true })
          .evaluate((el) => el.contains(document.activeElement)),
      );
      await page.keyboard.press("Tab");
      assert(
        await page
          .getByRole("searchbox", { name: "Search repositories", exact: true })
          .evaluate((el) => el === document.activeElement),
      );

      assert.equal(
        await page
          .getByRole("link", { name: "Manage GitHub access" })
          .getAttribute("href"),
        "/api/integrations/github/start?returnTo=reviews",
      );
      await page
        .getByRole("button", { name: "gholtzap/hexmix", exact: true })
        .click();
      await page
        .getByRole("searchbox", { name: "Search repositories", exact: true })
        .waitFor({ state: "hidden" });
      await repositoryButton.click();
      assert.equal(
        await page
          .getByRole("searchbox", { name: "Search repositories", exact: true })
          .inputValue(),
        "",
      );
      await page.keyboard.press("Escape");
      await page
        .getByRole("searchbox", { name: "Search repositories", exact: true })
        .waitFor({ state: "hidden" });
      await audit("image-collapsed");
      if (process.argv.includes("--source-only")) {
        connected = false;
        await page.reload();
        await page
          .getByRole("heading", { name: "Connect a repository" })
          .waitFor();
        await audit("disconnected");
        await context.close();
        continue;
      }

      await page
        .getByRole("button", { name: "Show change outlines", exact: true })
        .click();
      assert.equal(await page.locator(".change-outline:visible").count(), 0);
      await page
        .getByRole("button", { name: "Show change outlines", exact: true })
        .click();
      await page.getByRole("tab", { name: "Before", exact: true }).click();
      await page.getByRole("tab", { name: "Both", exact: true }).click();
      await audit("both-images");
      assert.equal(await page.locator(".change-outline:visible").count(), 2);
      await page.getByRole("tab", { name: "After", exact: true }).click();
      const download = page.waitForEvent("download");
      await headerAction("Download before evidence");
      assert.equal((await download).suggestedFilename(), "pr-1-before.png");
      await headerAction("Copy pull request link");
      assert.equal(
        await page.evaluate(() => navigator.clipboard.readText()),
        "https://github.com/gholtzap/hexmix/pull/1",
      );
      await page
        .getByRole("button", { name: "Toggle review queue", exact: true })
        .click();
      await page.locator(".review-queue-entry").first().waitFor();
      assert.equal(await page.locator(".review-queue-entry").count(), 20);
      assert.deepEqual(
        await page
          .locator(".review-queue-entry")
          .evaluateAll((nodes) =>
            nodes.map((node) =>
              Number(node.textContent!.match(/PR #(\d+)/)![1]),
            ),
          ),
        Array.from({ length: 20 }, (_, i) => i + 1),
      );
      await audit("queue-expanded");
      await page.locator(".review-queue-entry").last().focus();
      await page.waitForFunction(
        () =>
          ![...document.querySelectorAll(".review-queue-entry")]
            .at(-1)
            ?.classList.contains("queue-offscreen"),
      );
      await audit("queue-scrolled");
      await page.locator(".review-queue-entry").nth(1).click();
      if (width > 760)
        await page
          .getByRole("button", { name: "Close queue", exact: true })
          .click();
      await page
        .getByRole("button", { name: "Play video", exact: true })
        .waitFor();
      await page.waitForFunction(() =>
        [...document.querySelectorAll("video")]
          .filter((v) => v.getAttribute("aria-label"))
          .every((v) => v.duration > 0),
      );
      await audit("video-collapsed");
      await page.getByRole("tab", { name: "Both", exact: true }).click();
      await page
        .getByRole("button", { name: "Play both videos", exact: true })
        .click();
      await page.waitForFunction(() =>
        [...document.querySelectorAll("video")]
          .filter((v) => v.getAttribute("aria-label"))
          .every((v) => !v.paused),
      );
      await page
        .getByRole("button", { name: "Pause both videos", exact: true })
        .click();
      await audit("both-videos");
      await page.getByRole("slider").press("End");
      await page.getByRole("slider").press("Home");
      await page
        .getByRole("button", { name: "Sync timelines", exact: true })
        .click();
      await page.waitForFunction(() =>
        [...document.querySelectorAll("video[aria-label]")].every(
          (v) => (v as HTMLVideoElement).controls,
        ),
      );
      await audit("unlinked-videos");
      await page
        .getByRole("button", { name: "Sync timelines", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Playback settings", exact: true })
        .click();
      await audit("playback-menu");
      await page
        .getByRole("combobox", { name: "Playback speed" })
        .selectOption("1.5");
      await page.getByRole("checkbox", { name: "Mute", exact: true }).check();
      await page
        .getByRole("button", { name: "Close Playback settings", exact: true })
        .click();
      assert(
        await page
          .locator("video[aria-label]")
          .evaluateAll((videos) =>
            videos.every(
              (v) =>
                (v as HTMLVideoElement).playbackRate === 1.5 &&
                (v as HTMLVideoElement).muted,
            ),
          ),
      );
      await page
        .getByRole("button", { name: "Fullscreen", exact: true })
        .click();
      await page.waitForFunction(() => !!document.fullscreenElement);
      await page.waitForFunction(
        () =>
          !!document.fullscreenElement?.querySelector(
            ".comparison-heading [role=tab]",
          ),
      );
      await page
        .getByRole("button", { name: "Exit fullscreen", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Description", exact: true })
        .click();
      await audit("description");
      await page
        .getByRole("button", { name: "Close description", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Request changes", exact: true })
        .click();
      await page
        .getByLabel("What should change?")
        .fill("Keep the active palette selected.");
      await audit("changes-dialog");
      await page
        .getByRole("button", { name: "Send request", exact: true })
        .click();
      await page
        .getByText("Posted change request on pull request #2.", { exact: true })
        .waitFor();
      assert(
        calls.some(
          (c) =>
            c.path.endsWith("/comments") &&
            c.body.body.includes("Keep the active palette selected."),
        ),
      );
      await page
        .getByRole("button", { name: "Next review", exact: true })
        .click();
      assert(
        await page
          .getByRole("button", { name: "Merge to main", exact: true })
          .isDisabled(),
      );
      await audit("draft");
      await page
        .getByRole("button", { name: "Next review", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Merge to main", exact: true })
        .click();
      await audit("merge-dialog");
      await page
        .getByRole("button", { name: "Merge to main", exact: true })
        .click();
      await page
        .getByText("Merged pull request #4 to main.", { exact: true })
        .waitFor();
      assert(
        calls.some((c) => c.path.endsWith("/merge") && c.body.sha === sha),
      );
      await headerAction("Close PR");
      await audit("close-dialog");
      await page
        .getByRole("button", { name: "Close pull request", exact: true })
        .click();
      await page
        .getByText("Closed pull request #1.", { exact: true })
        .waitFor();
      await headerAction("Review history");
      await audit("history");
      await page
        .getByRole("button", { name: "Close Review history", exact: true })
        .click();
      await headerAction("Pull request details");
      await audit("details");
      await page
        .getByRole("button", {
          name: "Close Pull request details",
          exact: true,
        })
        .click();
      await headerAction("Move to back");
      await page
        .getByRole("heading", {
          name: "Keep the latest selected palette 3",
          exact: true,
        })
        .waitFor();
      const current = pulls.find((p) => p.number === 3)!;
      const savedBody = current.body;
      current.body = "";
      await headerAction("Refresh queue");
      await page.waitForURL(
        (url) =>
          /\/pull\/\d+$/.test(url.pathname) &&
          !url.pathname.endsWith("/pull/3"),
      );
      assert.equal(
        await page
          .getByRole("heading", {
            name: "Comparison evidence is missing",
            exact: true,
          })
          .count(),
        0,
      );
      await audit("ineligible-evidence-excluded");
      current.body = savedBody;
      mediaFailed = true;
      await headerAction("Refresh queue");
      await page
        .getByRole("alert")
        .filter({ hasText: "could not load" })
        .first()
        .waitFor();
      await audit("media-error");
      mediaFailed = false;
      fail = true;
      await headerAction("Refresh queue");
      await page
        .getByRole("heading", { name: "Could not load GitHub" })
        .waitFor();
      await audit("load-error");
      const failedUrl = page.url();
      await page.keyboard.press("ArrowRight");
      assert.equal(page.url(), failedUrl);
      fail = false;
      pulls.forEach((pr) => {
        pr.body = "";
      });
      await page
        .getByRole("button", { name: "Try again", exact: true })
        .click();
      await page
        .getByRole("heading", { name: "Nothing waiting for review" })
        .waitFor();
      assert.equal(
        await page
          .getByText("No open PRs target main.", { exact: true })
          .count(),
        0,
      );
      await audit("no-comparison-evidence");
      connected = false;
      await page.reload();
      await page
        .getByRole("heading", { name: "Connect a repository" })
        .waitFor();
      await audit("disconnected");
      await context.close();
    }
  connected = true;
  empty = false;
  fail = false;
  reset();
  if (
    cliOnly ||
    (!headingOnly &&
      !tooltipsOnly &&
      !recordFindings &&
      process.env.LUX_CI_REVIEW_CLI_LANE !== "unit")
  ) {
    // The CLI owns a separate browser. Release the functional-test browser first.
    await browser?.close();
    browser = null;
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
    await writeFile("artifacts/reviews/lintapple.json", result.stdout);
  }
} finally {
  if (!cliOnly)
    await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
  await browser?.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
const findings = reports.reduce(
  (total, report) => total + report.findings.length,
  0,
);
if ((headingOnly || tooltipsOnly || recordFindings) && findings) {
  console.log(
    `${tooltipsOnly ? "Tooltip" : headingOnly ? "Heading" : "Review"} interactions passed; ${findings} UI findings across ${reports.length} states.`,
  );
  process.exitCode = 1;
} else if (cliOnly) console.log("Review UI command check passed.");
else console.log(`Passed ${reports.length} review UI states.`);
