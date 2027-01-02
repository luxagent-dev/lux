import {
  releaseCases,
  releaseShare,
  releaseWidths,
} from "../scripts/test-cases.mjs";
import { pickInFindingMenu } from "./findings-page.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { createLux } from "./local-server.ts";
import { seedRunState } from "./run-fixture.ts";
import { checkPage } from "./ui-audit.ts";
import { innerSpace } from "./inner-space.ts";
import {
  checkCostPreview,
  checkCostTap,
  previewText,
} from "./run-cost-preview.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-run-review-"));
const output = "test-results/run-review";
await mkdir(output, { recursive: true });
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch();
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [];
// The local server has no hosted repair integration; seed its disabled UI contract.
const newPage = async (options?: Parameters<typeof browser.newPage>[0]) => {
  const page = await browser.newPage(options);
  await page.route("**/api/projects/*/repairs", (route) =>
    route.fulfill({
      json: {
        settings: {
          enabled: false,
          maxMinutes: 5,
          maxCostCents: 50,
          installationId: null,
        },
        reviewUrl: null,
        attempts: [],
      },
    }),
  );
  return page;
};
// The local server keeps no metered usage, so a run's cost is added to its
// detail response. Only the spend bar's display is under test here.
const withCost = async (
  page: Awaited<ReturnType<typeof newPage>>,
  runId: string,
  spentMicros: number,
  state: Record<string, unknown> = {},
) =>
  page.route(`**/api/runs/${runId}`, async (route) => {
    const response = await route.fetch();
    const detail = await response.json();
    await route.fulfill({
      response,
      json: {
        ...detail,
        cost: {
          currency: "USD",
          status: "estimated",
          model: { estimatedMicros: spentMicros, payer: "customer" },
          worker: { estimatedMicros: 0, payer: "lux", chargedMinutes: 0 },
          totalEstimatedMicros: spentMicros,
          tokens: { input: 252133, cachedInput: 212922, output: 4633 },
          modelUsage: [],
          workerAttempts: [],
          unknown: [],
          meteringUnknown: false,
          budgetMicros: 2_000_000,
          ...state,
        },
      },
    });
  });
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://example.com" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      name: "Checkout smoke test",
      mode: "first",
      projectId: project.id,
    }),
  );
  const run = await app.runner.startRun(agent.id);
  await seedRunState(app.store, run.id, "completed");
  const evidence = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "http",
    contextId: run.id,
    action: { method: "POST", url: "https://example.com/orders" },
    observation: { status: 500, body: "Order creation failed" },
  });
  const finding = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Checkout fails for returning customers",
    impact: "Customers using a saved address cannot place an order.",
    suggestedFix: "Resolve the saved address before creating the order.",
    severity: "high",
    surface: "https://example.com/checkout",
    expected: "An order is created.",
    actual: "Order creation returns 500.",
    steps: "Sign in, select a saved address, and place an order.",
    basis: "The checkout offers saved addresses.",
    verification: "Reproduced in a fresh session.",
    evidenceIds: [evidence.id],
    status: "confirmed",
    fingerprint: "saved-address",
  });
  const cartFinding = app.store.insert("finding", {
    ...finding,
    title: "Cart total does not update",
    severity: "medium",
    fingerprint: "cart-total",
  });
  app.store.insert("finding", {
    ...finding,
    title: "Coupon may be ignored",
    severity: "low",
    status: "suspected",
    fingerprint: "coupon",
  });
  for (const width of [1440]) {
    const page = await newPage({
      viewport: { width, height: 960 },
      colorScheme: "dark",
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await withCost(page, run.id, 167_500);
    await page.goto(`${app.origin}/#run/${run.id}`);
    await page.getByRole("tab", { name: "Findings", exact: true }).waitFor();
    assert.equal(await page.locator(".run-count").textContent(), "3");
    // Every bug is in one list, whatever status it was saved with.
    assert.equal(await page.locator(".run-finding-option").count(), 3);
    assert.equal(
      await page.getByRole("searchbox", { name: "Search findings" }).count(),
      0,
    );
    for (const old of [/Reported/, /Confirmed/, /Suspected/])
      assert.equal(await page.getByText(old).count(), 0);
    const marks = page.locator(".run-finding-option [data-run-severity] svg");
    assert.equal(await marks.count(), 3);
    assert.equal(
      new Set(
        await marks.evaluateAll((nodes) => nodes.map((node) => node.innerHTML)),
      ).size,
      3,
    );
    assert.equal(
      await page
        .locator(".finding-report-meta [data-run-severity]")
        .getAttribute("data-run-severity"),
      "high",
    );
    // The spend bar shows the share of the limit in color.
    const spend = page.getByRole("meter", {
      name: "Estimated cost",
      exact: true,
    });
    await page.getByRole("button", { name: /Estimated cost/ }).click();
    await spend.waitFor();
    assert.equal(
      await spend.getByText("$0.1675 of $2.00 limit", { exact: true }).count(),
      1,
    );
    const costs = page.getByRole("dialog", { name: "Run cost", exact: true });
    assert((await innerSpace(costs)) >= 12, "The costs touch the edge");
    // The limit is in the meter, so no other line repeats it.
    assert.equal(await costs.getByText("$2.00").count(), 1);
    assert.deepEqual(
      await costs
        .locator("dl > div")
        .evaluateAll((lines) =>
          lines.map((line) => [
            line.querySelector("dt")!.textContent,
            line.querySelector("dd")!.textContent,
          ]),
        ),
      [
        ["OpenAI, paid by you", "$0.1675"],
        ["Worker, paid by Lux", "$0.0000"],
        ["Input tokens", "252,133"],
        ["Cached input tokens", "212,922"],
        ["Output tokens", "4,633"],
      ],
    );
    assert.equal(
      await page.locator(".run-cost-meter").getAttribute("data-spend"),
      "low",
    );
    await page.keyboard.press("Escape");
    await spend.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: /Estimated cost/ }).click();
    await costs.getByRole("button", { name: "Close Run cost" }).click();
    await spend.waitFor({ state: "hidden" });
    await checkCostPreview(page);
    for (const [state, says] of [
      [
        { status: "pending" },
        ["Estimated cost", "Run or billing data is still pending."],
      ],
      [
        {
          status: "incomplete",
          meteringUnknown: true,
          unknown: ["Some model usage is unavailable."],
        },
        ["Unknown", "Some model usage is unavailable."],
      ],
      [
        {
          prepaid: {
            reservedMicros: 2_000_000,
            chargedMicros: 167_500,
            uncoveredMicros: 0,
            settledAt: "2026-12-31T10:00:00.000Z",
          },
        },
        ["Charged", "Paid from prepaid credits."],
      ],
    ] as const) {
      const other = await newPage({ viewport: { width, height: 960 } });
      await withCost(other, run.id, 167_500, state);
      await other.goto(`${app.origin}/#run/${run.id}`);
      const text = await previewText(other);
      for (const line of says)
        assert(text.includes(line), `${line}: ${text.join(" | ")}`);
      await other.close();
    }
    const phone = await newPage({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    await withCost(phone, run.id, 167_500);
    await phone.goto(`${app.origin}/#run/${run.id}`);
    await checkCostTap(phone);
    await phone.close();
    assert.equal(await page.getByText("Awaiting verification").count(), 0);
    assert.equal(await page.getByText("Review finding").count(), 0);
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      false,
    );
    const summary = page.locator(".run-finding-detail");
    assert(
      await summary.getByText(finding.impact!, { exact: true }).isVisible(),
    );
    assert(
      await summary
        .getByText("HTTP 500 · Internal server error", { exact: true })
        .isVisible(),
    );
    assert.equal(
      await summary
        .getByRole("link", {
          name: "Open full report",
          exact: true,
        })
        .getAttribute("href"),
      `#finding/${finding.id}`,
    );
    if (width >= 1100) {
      await page
        .getByRole("link", { name: /Cart total does not update/ })
        .click();
      await page
        .getByRole("region", { name: "Selected finding" })
        .getByRole("heading", {
          name: "Cart total does not update",
          exact: true,
        })
        .waitFor();
      const cartLink = page.getByRole("link", {
        name: /Cart total does not update/,
      });
      await cartLink.focus();
      app.store.update("finding", cartFinding.id, {
        actual: "The previous cart amount remains after an item is removed.",
      });
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await page
        .getByRole("region", { name: "Selected finding" })
        .getByText(
          "The previous cart amount remains after an item is removed.",
          { exact: true },
        )
        .waitFor();
      assert(
        await cartLink.evaluate(
          (element) => element === document.activeElement,
        ),
      );
      await page.getByRole("tab", { name: "Activity", exact: true }).click();
      await page.getByRole("tab", { name: "Findings", exact: true }).click();
      assert(
        await page
          .getByRole("region", { name: "Selected finding" })
          .getByRole("heading", {
            name: "Cart total does not update",
            exact: true,
          })
          .isVisible(),
      );
      await page
        .getByRole("link", { name: "Open full report", exact: true })
        .click();
      await page
        .getByRole("heading", {
          name: "Cart total does not update",
          exact: true,
        })
        .waitFor();
      await page
        .getByRole("navigation", { name: "Breadcrumb" })
        .getByRole("link", { name: "Run", exact: true })
        .click();
      await page
        .getByRole("region", { name: "Selected finding" })
        .getByRole("heading", {
          name: "Cart total does not update",
          exact: true,
        })
        .waitFor();
      await page.getByRole("link", { name: new RegExp(finding.title) }).focus();
      await page.keyboard.press("Enter");
      await page
        .getByRole("region", { name: "Selected finding" })
        .getByRole("heading", { name: finding.title, exact: true })
        .waitFor();
    }
    assert.equal(await page.getByRole("tab").count(), 4);
    for (const name of ["Findings", "Activity", "Logs", "Details"])
      assert(await page.getByRole("tab", { name, exact: true }).isVisible());
    await page.getByRole("tab", { name: "Activity", exact: true }).click();
    const activityModes = page.locator(".run-activity-modes");
    await activityModes.waitFor();
    reports.push({
      width,
      state: "activity-modes",
      ...(await checkPage(page, policy)),
    });
    const frame = await activityModes.boundingBox();
    const tabList = await activityModes.getByRole("tablist").boundingBox();
    assert(frame && tabList);
    assert(
      Math.abs(frame.width - tabList.width) < 1,
      "The activity frame must fit its tabs without an empty tail",
    );
    for (const tab of await activityModes.getByRole("tab").all()) {
      const box = await tab.boundingBox();
      assert(
        box && box.x >= frame.x && box.x + box.width <= frame.x + frame.width,
      );
      if (width === 390) assert(box.height >= 44);
      assert.equal(
        await tab.evaluate(
          (element) => getComputedStyle(element).paddingInlineStart,
        ),
        "12px",
      );
    }
    await page.screenshot({ path: `${output}/activity-tabs-${width}.png` });
    await page.getByRole("tab", { name: "Evidence", exact: true }).click();
    await page.getByRole("tab", { name: "Trace", exact: true }).click();
    await page.locator(".trace-workspace").waitFor();
    reports.push({ width, state: "trace", ...(await checkPage(page, policy)) });
    await page.getByRole("tab", { name: "Details", exact: true }).click();
    await page.getByRole("heading", { name: "Task", exact: true }).waitFor();
    await page.getByRole("tab", { name: "Findings", exact: true }).click();
    const report = await checkPage(page, policy);
    reports.push({ width, ...report });
    await page.screenshot({
      path: `${output}/outcome-${width}.png`,
      fullPage: true,
    });
    assert.deepEqual(errors, []);
    await page.close();
  }
  // Two identical responses in the same second must lead to different records.
  const retry = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "http",
    contextId: run.id,
    action: evidence.action,
    observation: evidence.observation,
  });
  app.store.update("finding", finding.id, {
    evidenceIds: [evidence.id, retry.id],
  });
  const requestsPage = await newPage();
  await requestsPage.goto(`${app.origin}/#run/${run.id}`);
  const links = requestsPage.locator(".run-requests a");
  await links.nth(1).waitFor();
  assert.equal(new Set(await links.allTextContents()).size, 2);
  for (const record of [evidence, retry]) {
    assert.equal(
      await links
        .filter({ hasText: record.id.slice(0, 8) })
        .getAttribute("href"),
      `#logs/${run.id}?finding=${finding.id}&record=${record.id}`,
    );
  }
  await requestsPage.close();
  const screenshotPage = await newPage({
    viewport: { width: 480, height: 280 },
  });
  await screenshotPage.setContent(
    '<html><body style="font:16px system-ui;padding:24px"><h1>Complete your order</h1><p>Saved address selected</p><p>We could not place your order.</p></body></html>',
  );
  const screenshot = await screenshotPage.screenshot({ type: "jpeg" });
  const captured = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "browser",
    contextId: run.id,
    action: { action: "click" },
    observation: {
      url: finding.surface,
      screenshot: {
        mediaType: "image/jpeg",
        data: screenshot.toString("base64"),
      },
    },
  });
  app.store.update("finding", finding.id, {
    evidenceIds: [captured.id, evidence.id],
  });
  await screenshotPage.setViewportSize({ width: 480, height: 960 });
  await screenshotPage.goto(`${app.origin}/#run/${run.id}`);
  const firstRow = screenshotPage.locator(".run-finding-option").first();
  await firstRow.focus();
  await screenshotPage.keyboard.press("Enter");
  const back = screenshotPage.getByRole("button", { name: "Back to findings" });
  await back.click();
  await firstRow.waitFor();
  assert(await firstRow.evaluate((row) => row === document.activeElement));
  // Leaving from the list comes back to the list, not to its first finding.
  await screenshotPage.goto(`${app.origin}/#runs`);
  await firstRow.waitFor({ state: "detached" });
  await screenshotPage.goBack();
  await firstRow.waitFor();
  assert.equal(await back.isVisible(), false);
  await firstRow.click();
  const preview = screenshotPage.getByRole("img", {
    name: `Saved evidence for ${finding.title}`,
    exact: true,
  });
  await preview.waitFor();
  await preview.evaluate((image: HTMLImageElement) => image.decode());
  await screenshotPage.screenshot({
    path: `${output}/screenshot-preview.png`,
    fullPage: true,
  });
  reports.push({
    state: "screenshot",
    ...(await checkPage(screenshotPage, policy)),
  });
  await screenshotPage.route(
    `**/api/evidence/${captured.id}/screenshot`,
    (route) => route.fulfill({ status: 404 }),
  );
  await screenshotPage.reload();
  await screenshotPage
    .getByRole("status")
    .filter({ hasText: "Screenshot unavailable." })
    .waitFor();
  assert(
    await screenshotPage
      .getByRole("heading", { name: finding.title, exact: true })
      .isVisible(),
  );
  await screenshotPage.goto(`${app.origin}/#finding/${finding.id}`);
  await screenshotPage
    .getByRole("link", { name: "Open full logs", exact: true })
    .waitFor();
  assert.equal(
    await screenshotPage
      .getByRole("heading", { name: finding.title, exact: true })
      .count(),
    1,
  );
  await screenshotPage.screenshot({
    path: `${output}/finding-review.png`,
    fullPage: true,
  });
  reports.push({
    state: "finding-review",
    ...(await checkPage(screenshotPage, policy)),
  });
  // The record this finding cites opens in the full log with its contents.
  await screenshotPage.locator(".finding-log a").first().click();
  await screenshotPage
    .locator(".run-log[data-linked]")
    .getByRole("button", { name: "Technical details", exact: true })
    .waitFor();
  await screenshotPage.goBack();
  for (const width of releaseWidths([320, 390, 1440])) {
    const actionsPage = await newPage({
      viewport: { width, height: width < 900 ? 844 : 900 },
      deviceScaleFactor: 2,
      hasTouch: width < 900,
      isMobile: width < 900,
    });
    await actionsPage
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: app.origin,
      });
    await actionsPage.goto(`${app.origin}/#finding/${finding.id}`);
    await actionsPage
      .getByRole("heading", { name: finding.title, exact: true })
      .waitFor();
    await actionsPage.locator(".finding-heading").waitFor();
    // The deferred Linear action changes the header columns when it mounts.
    // Wait for it before measuring controls or leaving the pointer over them.
    await actionsPage
      .getByRole("button", { name: "Create Linear issue", exact: true })
      .waitFor();
    const more = actionsPage.getByRole("button", {
      name: "More actions",
      exact: true,
    });
    const activate = async (
      control: ReturnType<typeof actionsPage.getByRole>,
    ) => (width < 900 ? control.tap() : control.click());
    const pick = async (name: string) => {
      await activate(more);
      await activate(actionsPage.getByRole("menuitem", { name, exact: true }));
    };
    await actionsPage
      .getByRole("link", { name: "Open full logs", exact: true })
      .waitFor();
    assert.equal(await more.getAttribute("aria-expanded"), "false");
    assert.equal(
      await actionsPage.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      false,
    );
    if (width < 900) {
      const box = (await more.boundingBox())!;
      assert(box.width >= 40 && box.height >= 40, "More actions fits a thumb");
    }
    // Tall enough for the whole report, so the bar with its actions covers none.
    const size = actionsPage.viewportSize()!;
    await actionsPage.setViewportSize({ width: size.width, height: 2400 });
    reports.push({
      width,
      state: "report",
      ...(await checkPage(actionsPage, policy)),
    });
    await actionsPage.setViewportSize(size);
    await actionsPage.screenshot({
      path: `${output}/finding-actions-${width}.png`,
    });
    const clipboard = () =>
      actionsPage.evaluate(() => navigator.clipboard.readText());
    await pick("Copy link");
    await actionsPage.getByText("Link copied.", { exact: true }).waitFor();
    assert.equal(await clipboard(), `${app.origin}/#finding/${finding.id}`);
    await pick("Copy page address");
    await actionsPage
      .getByText("Page address copied.", { exact: true })
      .waitFor();
    assert.equal(await clipboard(), finding.surface);
    await pick("Copy report");
    await actionsPage
      .getByText("Bug report copied.", { exact: true })
      .waitFor();
    const copied = await clipboard();
    assert(copied.includes(finding.impact!));
    assert(copied.includes(finding.suggestedFix!));
    const [file] = await Promise.all([
      actionsPage.waitForEvent("download"),
      pick("Download report"),
    ]);
    const filePath = `${output}/finding-download-${width}.json`;
    await file.saveAs(filePath);
    assert(
      JSON.stringify(JSON.parse(await readFile(filePath, "utf8"))).includes(
        finding.id,
      ),
    );
    // Linear has its own action, outside the menu.
    assert(
      await actionsPage
        .getByRole("button", { name: "Create Linear issue", exact: true })
        .isVisible(),
    );
    await activate(more);
    const menu = actionsPage.getByRole("menu");
    await menu.waitFor();
    for (const action of [
      "Priority, assignee and tags",
      "Add note",
      "Snooze finding",
      "Not a bug",
      "GitHub issue",
      "Jira issue",
      "Verify",
      "Save as regression test",
    ])
      assert(
        await menu
          .getByRole("menuitem", { name: action, exact: true })
          .isVisible(),
        `${action} is missing from More actions at ${width}px.`,
      );
    const shown = actionsPage.viewportSize()!;
    const box = (await menu.boundingBox())!;
    assert(
      box.x >= 0 &&
        box.y >= 0 &&
        box.x + box.width <= shown.width &&
        box.y + box.height <= shown.height,
      `More actions leaves the screen at ${width}px.`,
    );
    // Tall enough that the open menu and the action bar cover no report text.
    await actionsPage.setViewportSize({ width, height: 3200 });
    const opened = await checkPage(actionsPage, policy);
    // Base UI's own markers return the focus to an open menu.
    const marker = await Promise.all(
      opened.findings.map((found) =>
        actionsPage
          .locator(found.selector)
          .evaluate(
            (element) =>
              element.matches("[data-base-ui-focus-guard]") ||
              (element.matches("span[aria-owns]") && !element.textContent),
          ),
      ),
    );
    reports.push({
      width,
      state: "more-actions",
      ...opened,
      findings: opened.findings.filter((_, index) => !marker[index]),
    });
    await actionsPage.setViewportSize(shown);
    await actionsPage.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    assert(await more.evaluate((e) => e === document.activeElement));
    // Clipboard denial must still produce the existing failure feedback.
    await actionsPage.evaluate(() => {
      const notices: string[] = [];
      const record = () => {
        const text = document.querySelector("#notice")?.textContent ?? "";
        if (notices.at(-1) !== text) notices.push(text);
      };
      record();
      new MutationObserver(record).observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      const state = {
        notices,
        lastClick: "",
        lastWriteText: null as string | null,
      };
      document.addEventListener(
        "click",
        (event) => {
          if (event.target instanceof Element)
            state.lastClick =
              event.target.closest("button,[role=menuitem]")?.textContent ??
              event.target.tagName;
        },
        true,
      );
      Object.defineProperty(navigator.clipboard, "writeText", {
        configurable: true,
        value: (text: string) => {
          state.lastWriteText = text;
          return Promise.reject(new Error("Clipboard denied"));
        },
      });
      Object.assign(window, { copyDiagnostics: state });
    });
    try {
      await pick("Copy report");
      await actionsPage
        .getByText("The browser did not permit clipboard access.", {
          exact: true,
        })
        .waitFor();
    } catch (error) {
      const path = `${output}/copy-denied-${width}`;
      const captures = await Promise.allSettled([
        actionsPage.screenshot({ path: `${path}.png`, fullPage: true }),
        actionsPage
          .evaluate(() => ({
            clipboard: Reflect.get(window, "copyDiagnostics") ?? null,
            pageText: document.body.innerText,
          }))
          .then((details) =>
            writeFile(`${path}.json`, JSON.stringify(details, null, 2)),
          ),
      ]);
      for (const capture of captures)
        if (capture.status === "rejected") console.error(capture.reason);
      throw error;
    }
    await actionsPage.close();
  }
  const plainFinding = app.store.insert("finding", {
    ...finding,
    title: "Checkout behavior needs review",
    surface: "Checkout page",
    status: "suspected",
    queueState: "invalid",
    fingerprint: "report-without-web-url",
  });
  // A missing finding says so on its own page, and the message doesn't
  // follow you to the next page.
  {
    const page = await newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(
      `${app.origin}/#finding/00000000-0000-4000-8000-000000000000`,
    );
    await page.getByText("Finding not found", { exact: true }).waitFor();
    assert.equal(await page.locator("#notice").count(), 0);
    await page.evaluate(() => (window.location.hash = "agents"));
    await page.getByRole("heading", { level: 1, name: "Agents" }).waitFor();
    assert.equal(await page.locator("#notice").count(), 0);
    assert.equal(await page.getByText(/not found/i).count(), 0);
    await page.close();
  }
  // A long assignee email stays inside its dialog on a phone.
  app.store.update("finding", finding.id, { assigneeId: "user_long_email" });
  for (const width of releaseShare([320, 390], 0)) {
    const page = await newPage({
      viewport: { width, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    await page.route(/\/api\/findings\/team\?/, (route) =>
      route.fulfill({
        json: {
          members: [
            {
              userId: "user_long_email",
              email: "maya.rodriguez-hernandez@example.com",
              role: "member",
            },
          ],
        },
      }),
    );
    await page.goto(`${app.origin}/#finding/${finding.id}`);
    await pickInFindingMenu(page, "Priority, assignee and tags");
    const rail = page.getByRole("dialog", {
      name: "Priority, assignee and tags",
    });
    const assignee = rail.getByRole("combobox", { name: "Assignee" });
    await assignee.filter({ hasText: "maya.rodriguez" }).waitFor();
    const [box, controls] = await Promise.all([
      assignee.boundingBox(),
      rail.boundingBox(),
    ]);
    assert(
      box!.x + box!.width <= controls!.x + controls!.width + 0.5,
      `${width}px: the assignee picker stays inside its dialog`,
    );
    await page.screenshot({ path: `${output}/assignee-${width}.png` });
    await page.close();
  }
  app.store.update("finding", finding.id, { assigneeId: undefined });
  const plainPage = await newPage({ viewport: { width: 390, height: 844 } });
  await plainPage.goto(`${app.origin}/#finding/${plainFinding.id}`);
  await plainPage.locator(".queue-detail-card").waitFor();
  reports.push({
    width: 390,
    state: "report-without-web-url",
    ...(await checkPage(plainPage, policy)),
  });
  // A closed finding without a web address keeps what still applies to it.
  await plainPage
    .getByRole("button", { name: "More actions", exact: true })
    .click();
  await plainPage.getByRole("menu").waitFor();
  assert.deepEqual(await plainPage.getByRole("menuitem").allInnerTexts(), [
    "Priority, assignee and tags",
    "Add note",
    "Copy link",
    "Copy report",
    "Download report",
  ]);
  await plainPage.keyboard.press("Escape");
  await plainPage.close();
  app.store.remove("finding", plainFinding.id);
  await screenshotPage.route(`**/api/runs/${run.id}?view=results`, (route) =>
    route.fulfill({
      status: 503,
      json: { error: "Evidence temporarily unavailable." },
    }),
  );
  // Saved queue activity as older releases stored it: no prior state and a
  // separate close-reason row.
  const closing = "Outside the supported contract.";
  await screenshotPage.route(
    `**/api/findings/${finding.id}/queue`,
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const body = await response.json();
      const at = new Date().toISOString();
      const row = (kind: string, fromValue: unknown, toValue: unknown) => ({
        id: crypto.randomUUID(),
        actorUserId: "user_owner",
        actor: "Workspace owner",
        kind,
        fromValue,
        toValue,
        reason: kind === "priority" ? null : closing,
        createdAt: at,
      });
      body.activity = [
        row("state", null, "invalid"),
        row("closeReason", null, closing),
        row("priority", null, "high"),
      ];
      await route.fulfill({ response, json: body });
    },
  );
  await screenshotPage.reload();
  await screenshotPage
    .getByRole("button", { name: "Retry evidence", exact: true })
    .waitFor();
  await screenshotPage.unroute(`**/api/runs/${run.id}?view=results`);
  await screenshotPage
    .getByRole("button", { name: "Retry evidence", exact: true })
    .click();
  await screenshotPage
    .getByRole("link", { name: "Open full logs", exact: true })
    .waitFor();
  // Queue conflicts keep the closing reason editable until retry succeeds.
  // Priority and assignee are one step away; the state is always in view.
  await pickInFindingMenu(screenshotPage, "Priority, assignee and tags");
  const rail = screenshotPage.getByRole("dialog", {
    name: "Priority, assignee and tags",
  });
  for (const label of ["Priority", "Assignee"])
    await rail.getByRole("combobox", { name: label }).waitFor();
  await screenshotPage.keyboard.press("Escape");
  await rail.waitFor({ state: "hidden" });
  assert(
    await screenshotPage
      .getByRole("combobox", { name: "State", exact: true })
      .isVisible(),
  );
  const activity = screenshotPage.getByRole("region", {
    name: "Activity",
    exact: true,
  });
  await activity
    .getByRole("heading", { name: "Activity", exact: true })
    .waitFor();
  const activityRows = activity.getByRole("listitem");
  await activityRows.first().waitFor();
  assert.deepEqual(
    await activityRows.locator("div > p:first-of-type").allInnerTexts(),
    ["Moved to Invalid", "Priority set to High"],
  );
  const activityText = (await activityRows.allInnerTexts()).join("\n");
  assert(!activityText.includes("closeReason"), activityText);
  assert.equal(activityText.split(closing).length - 1, 1, activityText);
  assert.equal(
    await activityRows.filter({ hasText: "Workspace owner" }).count(),
    2,
  );
  await screenshotPage.unroute(`**/api/findings/${finding.id}/queue`);
  let writes = 0;
  // Queue-write fixture: first save fails, then succeeds. Production transition
  // rules remain covered by the existing finding queue database tests.
  await screenshotPage.route(
    `**/api/findings/${finding.id}/queue`,
    async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      writes++;
      const body = route.request().postDataJSON();
      assert.equal(body.state, "invalid");
      assert.equal(body.reason, "This is expected behavior.");
      if (writes === 1)
        return route.fulfill({
          status: 409,
          json: { error: "The bug changed. Try again." },
        });
      app.store.update("finding", finding.id, {
        queueState: body.state,
        closeReason: body.reason,
      });
      await route.fulfill({ json: {} });
    },
  );
  const chooseState = async (name: string) => {
    await screenshotPage
      .getByRole("combobox", { name: "State", exact: true })
      .click();
    await screenshotPage.getByRole("option", { name, exact: true }).click();
  };
  await chooseState("Invalid");
  const transition = screenshotPage.getByRole("dialog", {
    name: "Not a bug",
    exact: true,
  });
  await transition.waitFor();
  assert(
    await transition
      .getByRole("button", { name: "Mark not a bug", exact: true })
      .isDisabled(),
  );
  await transition.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(writes, 0);
  await chooseState("Invalid");
  await transition
    .getByRole("textbox", { name: "Why is this expected?", exact: true })
    .fill("This is expected behavior.");
  await transition
    .getByRole("button", { name: "Mark not a bug", exact: true })
    .click();
  await transition
    .getByRole("alert")
    .filter({ hasText: "The bug changed. Try again." })
    .waitFor();
  assert.equal(
    await transition
      .getByRole("textbox", { name: "Why is this expected?", exact: true })
      .inputValue(),
    "This is expected behavior.",
  );
  await transition
    .getByRole("button", { name: "Mark not a bug", exact: true })
    .click();
  await transition.waitFor({ state: "hidden" });
  assert.equal(writes, 2);
  await chooseState("Triage");
  await screenshotPage
    .getByRole("dialog", { name: "Move to Triage", exact: true })
    .waitFor();
  await screenshotPage
    .getByRole("dialog")
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await screenshotPage.close();
  await seedRunState(app.store, run.id, "blocked");
  app.store.update("run", run.id, {
    error: "The saved sign-in session expired.",
  });
  const resource = app.store.insert("resource", {
    runId: run.id,
    label: "Test order",
    method: "DELETE",
    url: "https://example.com/orders/test-1",
    verifyUrl: "https://example.com/orders/test-1",
    absentStatus: 404,
    identity: "test-1",
    contextId: run.id,
    phase: "explore",
    state: "failed",
    error: "Removal returned 403.",
  });
  for (const width of [1440]) {
    const recovery = await newPage({
      viewport: { width, height: 960 },
    });
    await recovery.goto(`${app.origin}/#run/${run.id}`);
    await recovery
      .getByText("Removal returned 403.", { exact: true })
      .waitFor();
    assert(
      await recovery
        .getByRole("button", { name: "Resume", exact: true })
        .isDisabled(),
    );
    assert(
      await recovery
        .getByRole("button", { name: "Stop and clean up", exact: true })
        .isVisible(),
    );
    assert.equal(
      await recovery
        .getByRole("button", { name: "Review activity", exact: true })
        .count(),
      0,
    );
    await recovery.getByRole("tab", { name: "Activity", exact: true }).click();
    await recovery
      .getByRole("tab", { name: "Timeline", exact: true })
      .waitFor();
    assert(
      await recovery
        .getByText("Removal returned 403.", { exact: true })
        .isVisible(),
    );
    await recovery.screenshot({
      path: `${output}/recovery-${width}.png`,
      fullPage: true,
    });
    reports.push({
      width,
      state: "blocked-cleanup",
      ...(await checkPage(recovery, policy)),
    });
    await recovery.close();
  }
  app.store.remove("resource", resource.id);
  await seedRunState(app.store, run.id, "completed");
  const failedAgent = app.store.insert(
    "agent",
    agentSchema.parse({
      name: "Account settings",
      mode: "first",
      projectId: project.id,
    }),
  );
  const failedRun = await app.runner.startRun(failedAgent.id);
  await seedRunState(app.store, failedRun.id, "failed");
  app.store.update("run", failedRun.id, {
    error: "The target site returned HTTP 503 for 4 minutes.",
  });
  for (const width of [1440]) {
    const failed = await newPage({ viewport: { width, height: 960 } });
    await failed.goto(`${app.origin}/#run/${failedRun.id}`);
    await failed
      .getByRole("heading", { name: "Run failed", exact: true })
      .waitFor();
    const runAgain = failed.getByRole("button", {
      name: "Run again",
      exact: true,
    });
    assert(await runAgain.isVisible());
    assert(await runAgain.isEnabled());
    assert.equal(
      await failed
        .getByRole("button", { name: "Review activity", exact: true })
        .count(),
      0,
    );
    assert(
      await failed
        .getByRole("button", { name: "Review agent settings", exact: true })
        .isVisible(),
    );
    assert(
      await failed
        .getByText(
          "No findings. This run failed before it reported anything.",
          {
            exact: true,
          },
        )
        .isVisible(),
    );
    await failed
      .locator(".run-actions")
      .getByRole("button", { name: "More", exact: true })
      .click();
    await failed
      .getByRole("menuitem", { name: "Edit and rerun", exact: true })
      .waitFor();
    await failed.keyboard.press("Escape");
    await failed.screenshot({
      path: `${output}/failed-${width}.png`,
      fullPage: true,
    });
    reports.push({
      width,
      state: "failed",
      ...(await checkPage(failed, policy)),
    });
    await failed.close();
  }
  await seedRunState(app.store, run.id, "completed");
  app.store.update("run", run.id, { error: undefined });
  app.store.remove("finding", finding.id);
  for (const item of app.store.list("finding"))
    app.store.remove("finding", item.id);
  const unconfirmed = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Saved card may be charged twice",
    impact: "A customer could pay twice for one order.",
    severity: "medium",
    surface: "https://example.com/checkout",
    expected: "One charge.",
    actual: "Two pending charges appear.",
    steps: "Pay with a saved card and refresh.",
    basis: "Observed once.",
    evidenceIds: [],
    status: "suspected",
    fingerprint: "double-charge",
  });
  const page = await newPage();
  await withCost(page, run.id, 1_900_000);
  await page.goto(`${app.origin}/#run/${run.id}`);
  // A completed run whose bugs were never confirmed must not claim it found nothing.
  await page.getByRole("tab", { name: "Findings", exact: true }).waitFor();
  assert.equal(await page.locator(".run-count").textContent(), "1");
  assert.equal(
    await page.getByRole("heading", { name: "No bugs found" }).count(),
    0,
  );
  // Without a suggested fix the link names the report, not a fix.
  const alone = page
    .getByRole("region", { name: "Bugs found" })
    .locator(".finding-report")
    .filter({ hasText: unconfirmed.title });
  await alone
    .getByRole("link", { name: "Review report", exact: true })
    .waitFor();
  // Every report shows what was expected, what happened, and the steps.
  for (const text of [
    unconfirmed.expected,
    unconfirmed.actual,
    unconfirmed.steps,
  ])
    assert(await alone.getByText(text, { exact: true }).first().isVisible());
  // Linear actions carry the Linear logo.
  const linear = alone.getByRole("button", { name: /Linear/ });
  await linear.waitFor();
  assert((await linear.locator("svg, img").count()) > 0);
  assert.equal(await page.getByText("Reported", { exact: true }).count(), 0);
  // The run heading already names the bugs, so no second heading repeats it.
  assert.equal(
    await page.getByRole("button", { name: "Not checked" }).count(),
    0,
  );
  assert.equal(await alone.getByText("Suggested fix").count(), 0);
  // At 95% of the limit the spend bar turns red.
  await page.getByRole("button", { name: /Estimated cost/ }).click();
  await page.getByRole("meter", { name: "Estimated cost" }).waitFor();
  assert.equal(
    await page.locator(".run-cost-meter").getAttribute("data-spend"),
    "high",
  );
  for (const [width, colorScheme] of releaseCases([1440, 390], [
    "dark",
    "light",
  ] as const)) {
    // A tall phone shows the whole report clear of the fixed phone bars,
    // as in agent-status-groups-browser.ts.
    await page.setViewportSize({ width, height: width > 600 ? 1000 : 2000 });
    await page.emulateMedia({ colorScheme });
    // Reload so the check reads settled colors, not a theme transition.
    await page.reload();
    await alone.waitFor();
    await page.getByRole("button", { name: /Estimated cost/ }).waitFor();
    const report = await checkPage(page, policy);
    reports.push({ width, colorScheme, state: "reported-only", ...report });
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      false,
    );
    await page.screenshot({
      path: `${output}/reported-bug-${width}-${colorScheme}.png`,
      fullPage: true,
    });
  }
  // Search starts with the tenth finding. Filtering must not change the run total.
  const extra = Array.from({ length: 8 }, (_, index) =>
    app.store.insert("finding", {
      ...unconfirmed,
      title: `Shipping total ${index + 1}`,
      severity: "low",
      fingerprint: `shipping-${index}`,
    }),
  );
  await page.reload();
  const rows = page.locator(".run-finding-option");
  await rows.nth(8).waitFor();
  const search = page.getByRole("searchbox", { name: "Search findings" });
  assert.equal(await search.count(), 0);
  extra.push(
    app.store.insert("finding", {
      ...unconfirmed,
      title: "Duplicate charge on retry",
      severity: "critical",
      fingerprint: "charge-retry",
    }),
  );
  await page.reload();
  await search.fill("SHIPPING");
  assert.equal(await rows.count(), 8);
  await page.getByRole("button", { name: "Filter by severity" }).click();
  await page.getByRole("menuitemradio", { name: /Critical/ }).click();
  await page.getByText("No matching findings").waitFor();
  await search.fill("");
  assert.equal(await rows.count(), 1);
  assert.equal(await page.locator(".run-count").textContent(), "10");
  await page.getByRole("button", { name: "Clear severity filter" }).click();
  assert.equal(await rows.count(), 10);
  for (const item of extra) app.store.remove("finding", item.id);
  app.store.remove("finding", unconfirmed.id);
  await page.goto("about:blank");
  await page.goto(`${app.origin}/#run/${run.id}`);
  await page
    .getByRole("heading", { name: "No bugs found", exact: true })
    .waitFor();
  await page.close();
  await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
  const failures = reports.filter((report: any) => report.findings.length);
  assert.deepEqual(failures, [], JSON.stringify(failures, null, 2));
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "node --import ./test/offline-openai.ts test/run-review-browser.ts",
        synthetic: true,
        paidCalls: 0,
        checks: [
          "confirmed/suspected result",
          "finding/evidence links and missing evidence recovery",
          "direct report exports, clipboard denial, and preserved More actions on phone and desktop",
          "activity frame fits its tabs and preserves mobile touch targets",
          "queue conflict keeps reason through retry",
          "blocked cleanup",
          "failed run recovery",
        ],
        artifacts: "test-results/run-review/report.json",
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
