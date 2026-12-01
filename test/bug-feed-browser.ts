import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, webkit } from "playwright";
import type { RequestListener } from "node:http";
import { createLux } from "./local-server.ts";
import type { Locator, Page } from "playwright";
// A tooltip must sit beside the control it names, not beside a wrapper.
async function tooltipBeside(page: Page, control: Locator, label: string) {
  const tip = page.locator("[role=tooltip]").filter({ hasText: label });
  await tip.waitFor({ state: "visible" });
  // Wait past open and collapse animations, then measure the settled layout.
  await page.waitForTimeout(700);
  const [a, b] = await Promise.all([control.boundingBox(), tip.boundingBox()]);
  assert(a && b, `${label} control and tooltip must be visible.`);
  const gapX = Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width), 0);
  const gapY = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height), 0);
  const overlaps =
    b.x < a.x + a.width &&
    a.x < b.x + b.width &&
    b.y < a.y + a.height &&
    a.y < b.y + b.height;
  assert(!overlaps, `${label} tooltip must not cover its control.`);
  assert(
    Math.max(gapX, gapY) <= 12,
    `${label} tooltip must sit beside its control; gap ${gapX}x${gapY}.`,
  );
}
import { agentSchema, projectSchema } from "../src/domain.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-feed-"));
const engine =
  process.env.LUX_FEED_BROWSER === "webkit" ? "webkit" : "chromium";
const output = `test-results/bug-feed${engine === "webkit" ? "-webkit" : ""}`;
await mkdir(output, { recursive: true });
await rm(join(output, "receipt.json"), { force: true });
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await (engine === "webkit" ? webkit : chromium).launch();
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const failures = new Map<string, string>();
const original = app.server.listeners("request")[0] as RequestListener;
app.server.removeAllListeners("request");
app.server.on("request", (request, response) => {
  const path = new URL(request.url || "/", app.origin).pathname;
  const message = failures.get(path);
  if (message) {
    failures.delete(path);
    response.writeHead(503, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: message }));
    return;
  }
  original(request, response);
});
const reports: (Awaited<ReturnType<typeof checkPage>> & {
  width: number;
  colorScheme: string;
  state?: string;
  contrastProof?: { selector: string }[];
})[] = [];
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://example.com" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({ mode: "first", projectId: project.id }),
  );
  const run = await app.runner.startRun(agent.id);
  app.store.update("run", run.id, { state: "completed" });
  execFileSync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x333333:s=480x320:d=2",
    "-pix_fmt",
    "yuv420p",
    "-y",
    join(directory, "reproduction.mp4"),
  ]);
  const clip = await readFile(join(directory, "reproduction.mp4"));
  const recording = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "agent_artifact",
    contextId: run.id,
    action: { action: "Recorded checkout" },
    observation: {
      recording: { mediaType: "video/mp4", data: clip.toString("base64") },
    },
  });
  const evidence = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "agent_report",
    contextId: run.id,
    action: { action: "Save and reload" },
    observation: { body: "Apartment 4B is absent after reload." },
  });
  const finding = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Apartment number disappears after saving",
    impact: "Customers cannot save a complete delivery address.",
    suggestedFix: "Persist the apartment field when saving an address.",
    severity: "medium",
    surface: "https://example.com/addresses",
    expected: "Apartment 4B remains after reload.",
    actual: "The apartment field is empty after reload.",
    steps: "Save apartment 4B and reload.",
    basis: "Observed twice.",
    evidenceIds: [evidence.id, recording.id],
    status: "suspected",
    fingerprint: "apartment",
  });
  const older = app.store.insert("finding", {
    ...finding,
    title: "Yesterday’s address failure",
    status: "confirmed",
    evidenceIds: [evidence.id],
  });
  app.store.db
    .prepare(
      "UPDATE records SET data=json_set(data,'$.createdAt',?) WHERE id=?",
    )
    .run(new Date(Date.now() - 86400000).toISOString(), older.id);
  app.store.insert("finding", {
    ...finding,
    title: "Unproven suggestion",
    impact: undefined,
    evidenceIds: [],
  });
  for (const width of [390, 1440])
    for (const colorScheme of ["dark", "light"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme,
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      app.store.update("finding", finding.id, { readBy: {} });
      await page.goto(app.origin);
      await page.getByRole("heading", { name: finding.title }).waitFor();
      assert.equal(await page.locator(".bug-feed-item").count(), 2);
      if (width > 768) {
        const collapse = page.getByRole("button", {
          name: "Collapse sidebar",
          exact: true,
        });
        await collapse.hover();
        await tooltipBeside(page, collapse, "Collapse sidebar");
        await collapse.click();
        const expand = page.getByRole("button", {
          name: "Expand sidebar",
          exact: true,
        });
        await expand.hover();
        await tooltipBeside(page, expand, "Expand sidebar");
        await expand.click();
        await page.mouse.move(width - 1, 1);
        await page
          .getByRole("button", { name: "Collapse sidebar", exact: true })
          .waitFor();
      }
      const currentCard = page.locator(`[data-finding-id="${finding.id}"]`);
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}-verification.png`,
        animations: "disabled",
      });
      assert(
        await currentCard
          .getByText("Needs verification", { exact: true })
          .isVisible(),
      );
      assert.equal(
        (await currentCard.locator(".fix-review-link").innerText()).trim(),
        "Review report",
      );
      const confirmedCard = page.locator(`[data-finding-id="${older.id}"]`);
      assert.equal(
        await confirmedCard
          .getByText("Needs verification", { exact: true })
          .count(),
        0,
      );
      assert.equal(
        (await confirmedCard.locator(".fix-review-link").textContent())?.trim(),
        "Review fix",
      );
      await page
        .getByRole("link", { name: "example.com/addresses", exact: true })
        .first()
        .waitFor();
      const group = page
        .locator(".bug-feed-day")
        .filter({ has: page.getByText("Today", { exact: true }) });
      await group.locator("summary").click();
      assert.equal(
        await page.getByRole("heading", { name: finding.title }).isVisible(),
        false,
      );
      await group.locator("summary").focus();
      await page.keyboard.press("Enter");
      await page.getByRole("heading", { name: finding.title }).waitFor();
      assert.equal(await page.getByText("Unproven suggestion").count(), 0);
      assert(
        await page
          .getByText(finding.impact!, { exact: true })
          .first()
          .isVisible(),
      );
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        ),
        false,
      );
      const search = page.getByRole("searchbox", {
        name: "Search fixes",
        exact: true,
      });
      const site = page.getByRole("combobox", { name: "Filter by site" });
      const siteBox = (await site.boundingBox())!;
      const searchBox = (await page
        .locator(".fix-feed-filters .search-field")
        .boundingBox())!;
      const toolbarBox = (await page
        .locator(".fix-feed-toolbar")
        .boundingBox())!;
      assert(Math.abs(siteBox.y - searchBox.y) < 1);
      assert(
        Math.abs(
          searchBox.x + searchBox.width - toolbarBox.x - toolbarBox.width,
        ) < 1,
      );
      assert(searchBox.width >= (width === 390 ? 250 : 280));
      if (width === 390) {
        assert(siteBox.height >= 44);
        assert(searchBox.height >= 44);
      }
      await site.focus();
      await page.keyboard.press("Tab");
      assert(
        await search.evaluate((input) => document.activeElement === input),
        "Tab moves from site selection to search.",
      );
      await search.fill("no matching delivery address");
      await page
        .getByText("No fixes match these filters.", { exact: true })
        .waitFor();
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}-active-search.png`,
        animations: "disabled",
      });
      assert(await search.isVisible(), "An active query must stay visible.");
      assert.equal(await search.inputValue(), "no matching delivery address");
      const searchReport = await checkPage(page, policy);
      reports.push({
        width,
        colorScheme,
        state: "active search",
        ...searchReport,
      });
      await search.fill("");
      await page.getByRole("heading", { name: finding.title }).waitFor();
      assert(await search.isVisible(), "The search field stays visible.");
      const report = await checkPage(page, policy);
      reports.push({ width, colorScheme, ...report });
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}.png`,
        fullPage: true,
        animations: "disabled",
      });
      failures.set(
        `/api/findings/${finding.id}/reproduction`,
        "Recording temporarily unavailable.",
      );
      failures.set(
        `/api/findings/${finding.id}/read`,
        "Read status unavailable.",
      );
      await page
        .getByRole("button", { name: "Watch reproduction", exact: true })
        .first()
        .click();
      await page.getByRole("dialog").waitFor();
      const dialog = page.getByRole("dialog");
      assert.equal(
        await dialog
          .getByRole("link", { name: "Review report", exact: true })
          .count(),
        1,
      );
      await dialog
        .getByText("Recording temporarily unavailable.", { exact: true })
        .waitFor();
      await page.waitForTimeout(700);
      assert.equal(
        await page
          .locator("[role=tooltip]")
          .filter({ hasText: /^Close$/ })
          .isVisible(),
        false,
        "Opening a dialog must not show its close tooltip.",
      );
      assert.equal(
        await dialog
          .getByRole("button", { name: "Close", exact: true })
          .count(),
        0,
        "The reproduction dialog closes from its heading button only.",
      );
      const closeControl = dialog.getByRole("button", {
        name: "Close Reproduction",
        exact: true,
      });
      await closeControl.hover();
      await tooltipBeside(page, closeControl, "Close");
      await page.mouse.move(1, 1);
      assert.equal(
        await page.locator(".bug-feed-item").first().getAttribute("data-read"),
        "false",
      );
      reports.push({
        width,
        colorScheme,
        state: "reproduction load failure",
        ...(await checkPage(page, policy)),
      });
      await dialog.getByRole("button", { name: "Retry", exact: true }).click();
      await dialog
        .getByText("Could not save read status.", { exact: true })
        .waitFor();
      await dialog
        .getByRole("button", { name: "Retry read status", exact: true })
        .click();
      await page.waitForFunction(
        () =>
          document
            .querySelector(".bug-feed-item")
            ?.getAttribute("data-read") === "true",
      );
      assert.equal(
        failures.size,
        0,
        "Both temporary HTTP failures must have been exercised.",
      );
      const video = page.getByLabel("Bug reproduction recording");
      await video.evaluate(async (v: HTMLVideoElement) => {
        await v.play();
      });
      await page.waitForFunction(
        () => document.querySelector("video")!.currentTime > 0,
      );
      await video.evaluate((v: HTMLVideoElement) => v.pause());
      await page.getByText(finding.steps, { exact: true }).waitFor();
      await page.waitForFunction(
        () =>
          document
            .querySelector(".bug-feed-item")
            ?.getAttribute("data-read") === "true",
      );
      const reproductionReport = await checkPage(page, policy);
      const contrastProof = await reviewUnmeasuredContrast(
        page,
        reproductionReport.findings,
      );
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}-reproduction.png`,
        fullPage: true,
      });
      reports.push({
        width,
        colorScheme,
        state: "reproduction",
        ...reproductionReport,
        contrastProof,
      });
      const reviewFix = page
        .getByRole("dialog")
        .getByRole("link", { name: /^Review (fix|report)$/ });
      assert.equal(
        await reviewFix.evaluate((e) => getComputedStyle(e).backgroundColor),
        "rgb(237, 237, 238)",
        "The review link is the dialog's primary button.",
      );
      await page
        .getByRole("button", { name: "Close Reproduction", exact: true })
        .click();
      await page.waitForFunction(
        () =>
          document.activeElement?.textContent?.trim() === "Watch reproduction",
      );
      assert.equal(
        await page.evaluate(() => document.activeElement?.textContent?.trim()),
        "Watch reproduction",
      );
      await page.reload();
      await page.getByRole("heading", { name: finding.title }).waitFor();
      assert.equal(
        await page.locator(".bug-feed-item").first().getAttribute("data-read"),
        "true",
      );
      assert.equal(
        await page
          .locator(".bug-feed-item")
          .first()
          .locator(".unread-dot")
          .count(),
        0,
      );
      assert.deepEqual(errors, []);
      await page.close();
    }
  // The finding page returns to the list the reader came from and leads with the fix.
  for (const width of [1440, 390]) {
    const page = await browser.newPage({
      viewport: { width, height: 520 },
      colorScheme: "dark",
    });
    const back = (name: string) =>
      page.locator(".app-header").getByRole("link", { name, exact: true });
    const fixFirst = async () => {
      await page.getByRole("heading", { name: finding.title }).waitFor();
      const top = async (name: string) =>
        (await page
          .getByRole("heading", { name, exact: true })
          .first()
          .boundingBox())!.y;
      await page
        .getByRole("heading", { name: "Fix this bug", exact: true })
        .waitFor();
      const suggested = await top("Suggested fix");
      const fix = await top("Fix this bug");
      const expected = await top("Expected behavior");
      const steps = await top("Steps to reproduce");
      assert(suggested < fix, "The suggested fix leads the fix panel.");
      assert(fix < expected && fix < steps, "The fix comes before evidence.");
      assert(
        suggested <
          (await page.getByText("Saved evidence").first().boundingBox())!.y,
      );
    };
    await page.goto(app.origin + "/#feed");
    const review = page
      .locator(".bug-feed-item")
      .filter({ hasText: finding.title })
      .getByRole("link", { name: /^Review (fix|report)$/ });
    await review.scrollIntoViewIfNeeded();
    const feedTop = await page.evaluate(() => window.scrollY);
    await review.click();
    await fixFirst();
    assert.equal(await back("Back to fixes").getAttribute("href"), "#feed");
    assert.equal(await back("Back to run").count(), 0);
    reports.push({
      width,
      colorScheme: "dark",
      state: "finding from feed",
      ...(await checkPage(page, policy)),
    });
    await page.screenshot({
      path: `${output}/${width}-finding-from-feed.png`,
      fullPage: true,
    });
    await back("Back to fixes").click();
    await review.waitFor();
    await page.waitForFunction(
      (expected) => Math.abs(window.scrollY - expected) <= 3,
      feedTop,
    );
    await page.goto(app.origin + "/#findings");
    await page
      .locator(`a[href="#finding/${finding.id}"]`)
      .filter({ hasText: /Review report/ })
      .first()
      .click();
    await page.getByRole("heading", { name: finding.title }).waitFor();
    assert.equal(
      await back("Back to findings").getAttribute("href"),
      "#findings",
    );
    await page.goto(app.origin + `/#run/${run.id}`);
    await page
      .locator(".finding-summary")
      .filter({ hasText: finding.title })
      .getByRole("link", { name: /Review/ })
      .click();
    await page.getByRole("heading", { name: finding.title }).waitFor();
    assert.equal(
      await back("Back to run").getAttribute("href"),
      `#run/${run.id}`,
    );
    await page.close();
    const fresh = await browser.newPage({
      viewport: { width, height: 900 },
      colorScheme: "dark",
    });
    await fresh.goto(app.origin + `/#finding/${finding.id}`);
    await fresh.getByRole("heading", { name: finding.title }).waitFor();
    assert.equal(
      await fresh
        .locator(".app-header")
        .getByRole("link", { name: "All fixes", exact: true })
        .getAttribute("href"),
      "#feed",
    );
    await fresh.close();
  }
  const urgent = app.store.insert("finding", {
    ...finding,
    title: "Expired card confirms the order",
    impact: "Orders are confirmed without payment.",
    severity: "high",
    surface: "https://example.com/checkout",
    fingerprint: "expired-card",
  });
  const minor = app.store.insert("finding", {
    ...finding,
    title: "Promo error stays after clearing the code",
    impact: "Customers think a valid order has a problem.",
    severity: "low",
    surface: "https://example.com/cart",
    fingerprint: "promo-error",
  });
  app.store.update("finding", finding.id, {
    readBy: { "local-test": new Date().toISOString() },
  });
  for (const width of [390, 1440])
    for (const colorScheme of ["dark", "light"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme,
      });
      await page.goto(app.origin);
      const today = page
        .locator(".bug-feed-day")
        .filter({ has: page.getByText("Today", { exact: true }) });
      await today.getByRole("heading", { name: urgent.title }).waitFor();
      const items = today.locator(".bug-feed-item");
      assert.deepEqual(await items.locator("h2").allTextContents(), [
        urgent.title,
        finding.title,
        minor.title,
      ]);
      const rows = await items.evaluateAll((articles) =>
        articles.map((article) => {
          const top = article.querySelector(".finding-report-top")!;
          const badge = top.querySelector(".badge");
          const url = top.querySelector(".fix-page-url")!;
          const dot = top.querySelector(".unread-dot");
          const box = (element: Element | null) =>
            element ? element.getBoundingClientRect() : null;
          return {
            severity: badge?.textContent,
            badgeBeforeUrl:
              !!badge &&
              !!(
                badge.compareDocumentPosition(url) &
                Node.DOCUMENT_POSITION_FOLLOWING
              ),
            dotLeftOfBadge: dot
              ? box(dot)!.right <= box(badge)!.left
              : undefined,
            titleLeft: Math.round(box(article.querySelector("h2"))!.left),
            badgeLeft: Math.round(box(badge)!.left),
          };
        }),
      );
      assert.deepEqual(
        rows.map((row) => row.severity),
        ["High", "Medium", "Low"],
      );
      assert(rows.every((row) => row.badgeBeforeUrl));
      assert.deepEqual(
        rows.map((row) => row.dotLeftOfBadge),
        [true, undefined, true],
        "Unread items show the dot before the severity badge.",
      );
      assert.equal(
        new Set(rows.flatMap((row) => [row.titleLeft, row.badgeLeft])).size,
        1,
        "Read and unread items share one left edge.",
      );
      const search = page.getByRole("searchbox", {
        name: "Search fixes",
        exact: true,
      });
      assert(await search.isVisible(), "The search field is always visible.");
      assert.equal(
        await page.getByRole("button", { name: "Search", exact: true }).count(),
        0,
      );
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        ),
        false,
      );
      reports.push({
        width,
        colorScheme,
        state: "severity order",
        ...(await checkPage(page, policy)),
      });
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}-severity.png`,
        fullPage: true,
      });
      await search.fill("Promo");
      await page.waitForFunction(
        () => document.querySelectorAll(".bug-feed-item").length === 1,
      );
      await page.getByRole("heading", { name: minor.title }).waitFor();
      await search.fill("");
      await page.waitForFunction(
        () => document.querySelectorAll(".bug-feed-item").length === 4,
      );
      await page.close();
    }
  await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
  assert(
    reports.every((report) =>
      report.findings.every(
        (finding) =>
          finding.rule === "text-contrast" &&
          finding.status === "unresolved" &&
          report.contrastProof?.some(
            (proof) => proof.selector === finding.selector,
          ),
      ),
    ),
    "See test-results/bug-feed/report.json for UI policy findings.",
  );
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "node --import ./test/offline-openai.ts test/bug-feed-browser.ts",
        synthetic: true,
        checks: [
          "Suspected reports show Needs verification and Review report",
          "Confirmed reports retain Review fix",
          "Reproduction dialog retains Review report through failure and retry",
          "Search, recording, read state and keyboard focus work at phone/desktop in both system schemes",
        ],
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
