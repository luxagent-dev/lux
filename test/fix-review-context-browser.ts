import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { seedRunState } from "./run-fixture.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { repairSettingsSchema } from "../src/repair-plan.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";

// Failure cases: lost search/site/status/page, the wrong return destination,
// restoration before results exist, collapsed date groups, lost keyboard focus,
// and feed filters leaking into the independent agent/history views.
const directory = await mkdtemp(join(tmpdir(), "lux-fix-context-"));
const output = "test-results/fix-review-context";
await mkdir(output, { recursive: true });
await rm(join(output, "receipt.json"), { force: true });
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipts: unknown[] = [];
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://example.com" }),
  );
  const other = app.store.insert(
    "project",
    projectSchema.parse({ name: "Docs", origin: "https://docs.example.com" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id, mode: "first" }),
  );
  const run = await app.runner.startRun(agent.id);
  await seedRunState(app.store, run.id, "completed");
  const evidence = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "http",
    contextId: run.id,
    action: { method: "POST", url: "https://example.com/addresses" },
    observation: { status: 500, body: "Address not saved." },
  });
  const findings = [];
  for (let i = 0; i < 29; i++) {
    const finding = app.store.insert("finding", {
      projectId: i === 28 ? other.id : project.id,
      runId: run.id,
      title: `Address ${String(i).padStart(2, "0")} is lost after saving`,
      impact: "Customers have to enter their delivery address again.",
      suggestedFix: "Persist the address before completing the save.",
      severity: "medium",
      surface: "https://example.com/addresses",
      expected: "The address persists.",
      actual: "The address disappears after reload.",
      steps: "Save the delivery address and reload.",
      basis: "The form offers to save the address.",
      evidenceIds: [evidence.id],
      status: "confirmed",
      fingerprint: `context-${i}`,
      ...(i >= 25 && i < 28 ? { queueState: "invalid" } : {}),
    });
    const createdAt = new Date();
    createdAt.setHours(12, 0, 0, 0);
    if (i >= 5) createdAt.setDate(createdAt.getDate() - 1);
    createdAt.setMinutes(59 - i);
    app.store.db
      .prepare(
        "UPDATE records SET data=json_set(data,'$.createdAt',?) WHERE id=?",
      )
      .run(createdAt.toISOString(), finding.id);
    findings.push(finding);
  }
  for (const width of process.argv.includes("--snapshot-only")
    ? []
    : [390, 1440])
    for (const colorScheme of ["dark", "light"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 900 },
        colorScheme,
        reducedMotion: "reduce",
      });
      page.setDefaultTimeout(10000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/api/projects/*/repairs", (route) =>
        route.fulfill({
          json: {
            settings: repairSettingsSchema.parse({ enabled: false }),
            attempts: [],
            reviewUrl: null,
          },
        }),
      );
      await page.route("**/api/deployments/github", (route) =>
        route.fulfill({ json: { installations: [] } }),
      );
      // A return must wait for the selected page rather than restoring against
      // an empty loading shell or the initial unfiltered feed.
      await page.route("**/api/findings/search", async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 180));
        await route.continue();
      });
      const audit = async (state: string) => {
        await page.mouse.move(0, 0);
        const report = await checkPage(page, policy);
        const contrastProof = [];
        const top = await page.evaluate(() => window.scrollY);
        for (const finding of report.findings) {
          if (
            finding.rule !== "text-contrast" ||
            finding.status !== "unresolved"
          )
            continue;
          const label = page.locator(finding.selector);
          const inherited = await label.evaluate((el) => {
            const style = getComputedStyle(el);
            return (
              el.parentElement?.tagName === "BUTTON" &&
              style.display === "contents" &&
              style.color === getComputedStyle(el.parentElement).color &&
              style.opacity === "1" &&
              style.filter === "none" &&
              style.mixBlendMode === "normal" &&
              style.textShadow === "none" &&
              style.backgroundImage === "none"
            );
          });
          if (!inherited) continue;
          // Kumo's boxless label can be partly under mobile navigation while
          // scrolling. Bring its real button into view and measure that same
          // inherited text color with the existing opaque/unobstructed proof.
          const parent = finding.selector.slice(
            0,
            finding.selector.lastIndexOf(" > "),
          );
          await label
            .locator("..")
            .evaluate((button) =>
              button.scrollIntoView({ block: "center", behavior: "instant" }),
            );
          const measured = await reviewUnmeasuredContrast(page, [
            { ...finding, selector: parent },
          ]);
          contrastProof.push({
            selector: finding.selector,
            button: parent,
            measured,
          });
        }
        await page.evaluate(
          (top) => window.scrollTo({ top, behavior: "instant" }),
          top,
        );
        receipts.push({ width, colorScheme, state, ...report, contrastProof });
        await writeFile(`${output}/ui.json`, JSON.stringify(receipts, null, 2));
        const measured = new Set(contrastProof.map((proof) => proof.selector));
        assert.deepEqual(
          report.findings.filter((finding) => !measured.has(finding.selector)),
          [],
        );
      };
      await page.goto(app.origin + "/#feed");
      await page.locator(".bug-feed-item").first().waitFor();
      await page.getByRole("combobox", { name: "Filter by site" }).click();
      await page
        .getByRole("option", { name: "example.com", exact: true })
        .click();
      await page.getByRole("button", { name: "Search", exact: true }).click();
      const search = page.getByRole("searchbox", { name: "Search fixes" });
      await search.fill("address");
      await page.getByRole("button", { name: "Next", exact: true }).click();
      await page.getByText("2 of 2", { exact: true }).waitFor();
      await page.waitForFunction(
        () => document.querySelectorAll(".bug-feed-item").length === 5,
      );
      const target = page.locator(".bug-feed-item").last();
      const targetId = (await target.getAttribute("data-finding-id"))!;
      const review = target.locator(".fix-review-link");
      await review.scrollIntoViewIfNeeded();
      await review.focus();
      const top = await page.evaluate(() => window.scrollY);
      await page.keyboard.press("Enter");
      await page.locator(".queue-detail-card").waitFor();
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}-return-link.png`,
      });
      const back = page.getByRole("link", {
        name: "Back to fixes",
        exact: true,
      });
      await back.waitFor();
      assert.equal(await back.getAttribute("href"), "#feed");
      await back.click();
      await page.getByText("2 of 2", { exact: true }).waitFor();
      assert.equal(await search.inputValue(), "address");
      assert.equal(
        await page
          .getByRole("combobox", { name: "Filter by site" })
          .innerText(),
        "example.com",
      );
      await page.waitForFunction(
        (id) =>
          document.activeElement?.closest<HTMLElement>("[data-finding-id]")
            ?.dataset.findingId === id,
        targetId,
      );
      assert(
        Math.abs((await page.evaluate(() => window.scrollY)) - top) <= 2,
        "Restore the saved scroll after results load.",
      );
      await audit("page-two-return");
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}-restored.png`,
      });
      await page.keyboard.press("Enter");
      await page.locator(".queue-detail-card").waitFor();
      await page.goBack();
      await page.getByText("2 of 2", { exact: true }).waitFor();
      assert.equal(await search.inputValue(), "address");
      // Expanded older date groups survive a review, too.
      await page.getByRole("button", { name: "Previous", exact: true }).click();
      await page.getByText("1 of 2", { exact: true }).waitFor();
      await page.waitForFunction(
        () => document.querySelectorAll(".bug-feed-item").length === 20,
      );
      const yesterday = page
        .locator(".bug-feed-day")
        .filter({ hasText: "Yesterday" });
      if (
        !(await yesterday.evaluate((day) => (day as HTMLDetailsElement).open))
      )
        await yesterday.locator("summary").click();
      await yesterday.locator(".fix-review-link").first().click();
      await page.locator(".queue-detail-card").waitFor();
      await page.goBack();
      await page.getByText("1 of 2", { exact: true }).waitFor();
      await page.waitForFunction(() =>
        [...document.querySelectorAll("details.bug-feed-day")].some(
          (d) =>
            d.querySelector("summary")?.textContent?.includes("Yesterday") &&
            (d as HTMLDetailsElement).open,
        ),
      );
      await page.getByRole("button", { name: "Reviewed", exact: true }).click();
      await page.waitForFunction(
        () => document.querySelectorAll(".bug-feed-item").length === 3,
      );
      await page.locator(".fix-review-link").first().click();
      await page.locator(".queue-detail-card").waitFor();
      await back.click();
      assert.equal(
        await page
          .getByRole("button", { name: "Reviewed", exact: true })
          .getAttribute("aria-pressed"),
        "true",
      );
      await page.waitForFunction(
        () => document.querySelectorAll(".bug-feed-item").length === 3,
      );
      assert.equal(await search.inputValue(), "address");
      await audit("reviewed-return");
      await page.getByRole("button", { name: "Agents", exact: true }).click();
      assert.equal(
        await page
          .getByRole("searchbox", { name: "Search", exact: true })
          .inputValue(),
        "",
      );
      await page.goto(app.origin + "/#findings");
      await page.locator(".finding-inbox .bug-feed-item").first().waitFor();
      await page.locator(".finding-inbox .fix-review-link").first().click();
      await page.locator(".queue-detail-card").waitFor();
      assert.equal(
        await page
          .getByRole("link", { name: "Back to findings", exact: true })
          .getAttribute("href"),
        "#findings",
      );
      // A fresh direct link has no remembered origin and returns to All fixes.
      await page.goto("about:blank");
      await page.goto(app.origin + "/#finding/" + findings[0]!.id);
      await page.locator(".queue-detail-card").waitFor();
      assert.equal(
        await page
          .getByRole("link", { name: "All fixes", exact: true })
          .getAttribute("href"),
        "#feed",
      );
      assert.deepEqual(errors, []);
      await page.close();
    }
  const initialState = await (await fetch(app.origin + "/api/state")).json();
  const initialFeed = await (
    await fetch(app.origin + "/api/findings/search", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-lux-csrf": initialState.csrf,
      },
      body: JSON.stringify({
        actionableOnly: true,
        feedStatus: "needs_review",
        page: 1,
        pageSize: 20,
      }),
    })
  ).json();
  const bootstrap = await build({
    stdin: {
      contents: `import React from 'react';import{createRoot}from'react-dom/client';import{Dashboard}from ${JSON.stringify(resolve("web/app.tsx"))};createRoot(document.getElementById('root')).render(React.createElement(Dashboard,{initialState:${JSON.stringify(initialState)},initialFeed:${JSON.stringify(initialFeed)}}));`,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const snapshotPage = await browser.newPage({
    viewport: { width: 390, height: 844 },
  });
  snapshotPage.setDefaultTimeout(10000);
  let holdSearch = false;
  let releaseSearch!: () => void;
  const heldSearch = new Promise<void>((resolve) => {
    releaseSearch = resolve;
  });
  try {
    await snapshotPage.route("**/app.js", (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: bootstrap.outputFiles[0]!.text,
      }),
    );
    await snapshotPage.route("**/api/projects/*/repairs", (route) =>
      route.fulfill({
        json: {
          settings: repairSettingsSchema.parse({ enabled: false }),
          attempts: [],
          reviewUrl: null,
        },
      }),
    );
    await snapshotPage.route("**/api/deployments/github", (route) =>
      route.fulfill({ json: { installations: [] } }),
    );
    await snapshotPage.route("**/api/findings/search", async (route) => {
      if (holdSearch) await heldSearch;
      await route.continue();
    });
    await snapshotPage.goto(app.origin + "/#feed");
    const first = snapshotPage.locator(".bug-feed-item").first();
    const reviewedId = (await first.getAttribute("data-finding-id"))!;
    await first.locator(".fix-review-link").click();
    await snapshotPage.locator(".queue-detail-card").waitFor();
    app.store.update("finding", reviewedId, { queueState: "invalid" });
    holdSearch = true;
    const freshRequest = snapshotPage.waitForRequest(
      (request) => request.url().endsWith("/api/findings/search"),
      { timeout: 10000 },
    );
    await snapshotPage
      .getByRole("link", { name: "Back to fixes", exact: true })
      .click();
    await freshRequest;
    assert.equal(
      await snapshotPage.locator(".bug-feed-item").count(),
      0,
      "Returning must not render the stale initial feed while waiting for fresh results.",
    );
    assert(
      await snapshotPage
        .getByText("Loading fixes…", { exact: true })
        .isVisible(),
    );
    releaseSearch();
    await snapshotPage.locator(".bug-feed-item").first().waitFor();
    assert.equal(
      await snapshotPage.locator(`[data-finding-id="${reviewedId}"]`).count(),
      0,
    );
    await snapshotPage.waitForFunction(
      () => document.activeElement?.textContent?.trim() === "Needs review",
    );
    receipts.push({
      state: "fresh-results-after-initial-snapshot",
      passed: true,
    });
  } finally {
    releaseSearch();
    await snapshotPage.close();
  }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "node --import ./test/offline-openai.ts test/fix-review-context-browser.ts",
        synthetic: true,
        noPaidCalls: true,
        checks: [
          "site/query/status/page survive review",
          "back link and browser Back",
          "date expansion, keyboard focus and delayed-result scroll restoration",
          "independent agent filters",
          "All findings origin and direct-link fallback",
          "fresh results replace the initial server snapshot on return",
        ],
        results: receipts,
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
