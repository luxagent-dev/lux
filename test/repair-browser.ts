import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-repair-ui-"));
const app = await createLux({ directory, port: 0, worker: false });
const project = app.store.insert(
  "project",
  projectSchema.parse({ name: "Shop", origin: "https://shop.example" }),
);
const agent = app.store.insert(
  "agent",
  agentSchema.parse({
    mode: "first",
    projectId: project.id,
    name: "Find shop bugs",
  }),
);
const { repairSettingsSchema } = await import("../src/repair-plan.ts");
let settings = repairSettingsSchema.parse({ enabled: false });
let attempts: any[] = [];
let fail = false;
let failStatus = false;
let statusReads = 0;
let createRequests = 0;
const source = await app.runner.startRun(agent.id);
app.store.update("run", source.id, { state: "completed" });
const finding = app.store.insert("finding", {
  runId: source.id,
  projectId: project.id,
  status: "confirmed",
  severity: "medium",
  title: "Keep the latest selected palette",
  surface: "/",
  basis: "Latest user choice",
  expected: "Green remains selected",
  actual: "Red replaces green",
  steps: "Paste red, then green",
  evidenceIds: [],
  fingerprint: "fixture",
  assertion: { field: "body", operator: "contains", value: "green" },
});
const original = app.server.listeners("request")[0] as any;
app.server.removeAllListeners("request");
app.server.on("request", async (req, res) => {
  if (
    req.url === `/api/findings/${finding.id}/repair` &&
    req.method === "POST"
  ) {
    createRequests++;
    attempts = [
      {
        id: source.id,
        state: "running",
        createdAt: new Date(Date.now() - 120000).toISOString(),
        maxMinutes: settings.maxMinutes,
        repair: { findingId: finding.id, repository: "acme/shop", revision: 1 },
      },
    ];
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: source.id }));
    return;
  }
  if (req.url?.startsWith(`/api/projects/${project.id}/repairs`)) {
    if (req.method === "GET") {
      statusReads++;
      if (failStatus) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Could not refresh fix status." }));
        return;
      }
    }
    if (req.method === "PUT") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      if (fail) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "Connect GitHub with repository write access.",
          }),
        );
        return;
      }
      settings = repairSettingsSchema.parse(
        JSON.parse(Buffer.concat(chunks).toString()),
      );
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        settings,
        attempts,
        reviewUrl: "#reviews",
      }),
    );
    return;
  }
  if (req.url === "/api/reviews/repositories") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        repositories: [{ id: 1, full_name: "acme/shop" }],
        hasMore: false,
      }),
    );
    return;
  }
  if (req.url === "/api/deployments/github") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        installations: [
          { installation_id: 42, account_login: "gholtzap" },
          { installation_id: 43, account_login: "acme" },
        ],
      }),
    );
    return;
  }
  return original(req, res);
});
const output = "artifacts/repair/ui";
await mkdir(output, { recursive: true });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const reports: any[] = [];
// Lintapple is resolved from the installed CLI package without adding a dependency.
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
try {
  for (const width of [390, 1440])
    for (const theme of ["dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme: theme,
      });
      const page = await context.newPage();
      let releaseResult!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseResult = resolve;
      });
      await page.route(`**/api/runs/${source.id}`, async (route) => {
        console.log("GATE", width);
        await gate;
        await route.continue();
      });
      const measure = async (label: string) => {
        console.log(
          "MEASURE",
          width,
          label,
          JSON.stringify(
            await page.evaluate(() => {
              const row = document.querySelector(".agent-fix-summary")!;
              const y = row.getBoundingClientRect().top;
              const parts = [
                ...document.querySelectorAll(
                  ".agent-detail-view, .agent-detail-top, .agent-results-column, .agent-results-column > *, .agent-configuration, .agent-configuration > *, .agent-configuration > section > *, .agent-fix-summary, .verification-settings",
                ),
              ];
              const matches = [...document.querySelectorAll("*")].filter(
                (el) => {
                  const b = el.getBoundingClientRect();
                  const cs = getComputedStyle(el);
                  return [
                    b.height,
                    b.height +
                      parseFloat(cs.marginTop) +
                      parseFloat(cs.marginBottom),
                    b.top + scrollY,
                    b.bottom + scrollY,
                  ].some((d) => Math.abs(d - 385) < 1 || Math.abs(d - 261) < 1);
                },
              );
              const info = (el: Element) => {
                const b = el.getBoundingClientRect();
                return [el.className || el.tagName, b.top + scrollY, b.height];
              };
              return {
                y,
                scrollY,
                doc: document.documentElement.scrollHeight,
                focus: row === document.activeElement,
                parts: parts.map(info),
                matches: matches.map(info),
              };
            }),
          ),
        );
      };
      await page.addInitScript(() => {
        let last = "";
        const trace = () => {
          const row = document.querySelector(".agent-fix-summary");
          const report = JSON.stringify([
            scrollY,
            innerHeight,
            document.documentElement.scrollHeight,
            row?.getBoundingClientRect().top,
            document
              .querySelector(".agent-results-column")
              ?.getBoundingClientRect().height,
            document
              .querySelector(".agent-configuration")
              ?.getBoundingClientRect().height,
            document.querySelector("[role=dialog]")?.getBoundingClientRect()
              .height,
          ]);
          if (report !== last) {
            console.log("TRACE", Math.round(performance.now()), report);
            last = report;
          }
          requestAnimationFrame(trace);
        };
        requestAnimationFrame(trace);
      });
      page.on("console", (msg) => {
        if (msg.text().startsWith("TRACE")) console.log(width, msg.text());
      });
      await page.goto(app.origin + `/#agent/${agent.id}`);
      const dialog = page.getByRole("dialog");
      const fixes = page.getByRole("button", { name: /^Automatic fixes/ });
      const openSettings = async () => {
        await fixes.press("Enter");
        await dialog
          .getByRole("heading", { name: "Automatic fixes", exact: true })
          .waitFor();
        await dialog.getByRole("switch", { name: "Draft fixes" }).waitFor();
      };
      const save = async () => {
        const saved = page.waitForResponse(
          (response) =>
            response.request().method() === "PUT" &&
            new URL(response.url()).pathname ===
              `/api/projects/${project.id}/repairs`,
        );
        await dialog
          .getByRole("button", { name: "Save", exact: true })
          .press("Enter");
        return saved;
      };
      await fixes.filter({ hasText: /Off|On/ }).waitFor();
      await measure("loading");
      releaseResult();
      // The latest result loads above the settings and can move the row.
      await page.getByRole("link", { name: "View result" }).waitFor();
      await page.waitForLoadState("networkidle");
      await fixes.scrollIntoViewIfNeeded();
      const position = await fixes.boundingBox();
      await measure("ready");
      await openSettings();
      const audit = async (state: string) => {
        // Tall enough for the whole report, so its action bar covers none of it.
        if (state.startsWith("finding-"))
          await page.setViewportSize({ width, height: 2400 });
        await page.mouse.move(0, 0);
        const report = await checkPage(page, policy);
        // Text over a row divider cannot be measured automatically; measure it.
        const contrastProof = await reviewUnmeasuredContrast(
          page,
          report.findings,
        );
        const measured = new Set(contrastProof.map((proof) => proof.selector));
        reports.push({ width, theme, state, ...report, contrastProof });
        await writeFile(
          `${output}/${width}-${theme}-${state}.json`,
          JSON.stringify({ ...report, contrastProof }, null, 2),
        );
        await page.screenshot({
          path: `${output}/${width}-${theme}-${state}.png`,
          fullPage: true,
        });
        if (await page.getByRole("dialog").isVisible())
          await page.getByRole("dialog").screenshot({
            path: `${output}/${width}-${theme}-${state}-dialog.png`,
          });
        assert.deepEqual(
          report.findings.filter((finding) => !measured.has(finding.selector)),
          [],
        );
        await page.setViewportSize({ width, height: 900 });
      };
      await audit("disabled");
      assert.equal(
        await dialog.getByRole("button", { name: "Refresh fixes" }).count(),
        0,
      );
      await dialog.getByRole("switch", { name: "Draft fixes" }).click();
      await dialog
        .getByRole("combobox", { name: "Repository" })
        .selectOption("acme/shop");
      const buildRow = dialog.getByRole("button", {
        name: /^Build and checks/,
      });
      assert.match(await buildRow.innerText(), /Defaults/);
      await buildRow.click();
      await dialog.getByRole("textbox", { name: "Start script" }).waitFor();
      assert.equal(
        await dialog.getByRole("textbox", { name: "Check 1" }).inputValue(),
        "test",
      );
      assert.equal(
        await dialog.getByRole("textbox", { name: "Folder 1" }).inputValue(),
        "src",
      );
      await dialog.getByRole("button", { name: "Add check" }).click();
      await dialog.getByRole("textbox", { name: "Check 2" }).fill("typecheck");
      await audit("build-and-checks");
      // Removing a row by keyboard goes on to the row that adds one. A second
      // Enter must not remove another row or close the window.
      await dialog.getByRole("button", { name: "Add check" }).click();
      await dialog.getByRole("button", { name: "Remove check 3" }).focus();
      await page.keyboard.press("Enter");
      const checks = dialog.getByRole("group", { name: "Check", exact: true });
      assert.equal(await checks.getByRole("textbox").count(), 2);
      assert.equal(
        await page.evaluate(() => document.activeElement?.textContent),
        "Add check",
      );
      await page.keyboard.press("Enter");
      assert.equal(await checks.getByRole("textbox").count(), 3);
      assert.equal(
        await dialog.getByRole("textbox", { name: "Check 2" }).inputValue(),
        "typecheck",
      );
      await dialog.getByRole("button", { name: "Remove check 3" }).click();
      await dialog.getByRole("button", { name: "Back", exact: true }).click();
      assert.match(await buildRow.innerText(), /Custom/);
      // 10 min down to 5 min, and $1.00 down to $0.50.
      for (let step = 0; step < 5; step++)
        await dialog
          .getByRole("button", { name: "Decrease time limit" })
          .click();
      for (let step = 0; step < 2; step++)
        await dialog
          .getByRole("button", { name: "Decrease cost limit" })
          .click();
      await dialog.getByText("5 min", { exact: true }).waitFor();
      await dialog.getByText("$0.50", { exact: true }).waitFor();
      assert.equal((await save()).status(), 200);
      await dialog.waitFor({ state: "hidden" });
      await measure("saved");
      assert.equal(settings.enabled, true);
      assert.equal(settings.repository, "acme/shop");
      assert.equal(settings.installationId, 42);
      assert.deepEqual(settings.checkScripts, ["test", "typecheck"]);
      assert.deepEqual(settings.sourcePaths, ["src"]);
      assert.equal(settings.maxMinutes, 5);
      assert.equal(settings.maxCostCents, 50);
      await fixes
        .filter({ hasText: "On · acme/shop" })
        .and(page.locator(":focus"))
        .waitFor();
      assert.deepEqual(await fixes.boundingBox(), position);
      await openSettings();
      assert.equal(
        await dialog
          .getByRole("switch", { name: "Draft fixes" })
          .getAttribute("aria-checked"),
        "true",
      );
      await audit("enabled");
      // Another account has other repositories, so the choice is cleared.
      await dialog
        .getByRole("combobox", { name: "GitHub account" })
        .selectOption("43");
      assert.equal(
        await dialog.getByRole("combobox", { name: "Repository" }).inputValue(),
        "",
      );
      await audit("account-selection");
      await dialog
        .getByRole("combobox", { name: "GitHub account" })
        .selectOption("42");
      await dialog
        .getByRole("combobox", { name: "Repository" })
        .selectOption("acme/shop");
      fail = true;
      assert.equal((await save()).status(), 409);
      await dialog
        .getByRole("alert")
        .filter({ hasText: "Connect GitHub" })
        .waitFor();
      await dialog
        .getByRole("button", { name: "Save", exact: true })
        .and(page.locator(":enabled"))
        .waitFor();
      await audit("access-error");
      fail = false;
      // Cancel discards the unsaved change.
      await dialog.getByRole("button", { name: "Increase time limit" }).click();
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      await fixes.and(page.locator(":focus")).waitFor();
      assert.deepEqual(await fixes.boundingBox(), position);
      assert.equal(settings.maxMinutes, 5);
      await page.goto(app.origin + `/#finding/${finding.id}`);
      const panel = page.locator(".finding-fix-panel");
      await panel
        .getByRole("heading", { name: "Fix this bug", exact: true })
        .waitFor();
      const create = panel.getByRole("button", {
        name: "Create draft fix",
        exact: true,
      });
      await create.waitFor();
      assert.equal(await create.locator('svg[aria-hidden="true"]').count(), 1);
      await audit("finding-ready");
      await panel
        .getByRole("button", { name: "Project settings", exact: true })
        .click();
      await dialog.getByRole("button", { name: "Increase cost limit" }).click();
      assert.equal((await save()).status(), 200);
      await dialog.waitFor({ state: "hidden" });
      await panel.getByText("$0.75", { exact: true }).waitFor();
      assert.equal(await panel.locator("form").count(), 0);
      await page.clock.install();
      await create.click();
      await panel
        .getByRole("heading", { name: "Fix in progress", exact: true })
        .waitFor();
      assert.equal(
        createRequests,
        reports.filter((r) => r.state === "finding-ready").length,
      );
      assert.equal(
        await page.getByRole("group", { name: "Cost limit" }).count(),
        0,
      );
      await panel.locator(".fix-live-indicator").waitFor();
      await page.emulateMedia({ reducedMotion: "reduce" });
      assert.equal(
        await panel
          .locator(".fix-live-indicator")
          .evaluate((el) => getComputedStyle(el).animationName),
        "none",
      );
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await audit("finding-running");
      const advancePoll = async () => {
        const response = page.waitForResponse(
          (r) =>
            r.request().method() === "GET" &&
            new URL(r.url()).pathname === `/api/projects/${project.id}/repairs`,
        );
        await page.clock.runFor(5100);
        await response;
      };
      settings = { ...settings, maxMinutes: 7 };
      await advancePoll();
      assert.equal(await panel.locator("dd").last().innerText(), "5 min");
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "hidden",
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      const hiddenReads = statusReads;
      await page.clock.runFor(11000);
      assert.equal(statusReads, hiddenReads);
      const resume = page.waitForResponse(
        (r) =>
          r.request().method() === "GET" &&
          new URL(r.url()).pathname === `/api/projects/${project.id}/repairs`,
      );
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await resume;
      failStatus = true;
      await advancePoll();
      await panel
        .getByRole("alert")
        .filter({ hasText: "Could not refresh fix status." })
        .waitFor();
      assert.equal(await panel.locator(".fix-live-indicator").count(), 0);
      const failedReads = statusReads;
      await page.clock.runFor(11000);
      assert.equal(statusReads, failedReads);
      const retryResponse = page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname ===
            `/api/projects/${project.id}/repairs`,
      );
      await panel
        .getByRole("button", { name: "Retry status", exact: true })
        .click();
      assert.equal((await retryResponse).status(), 503);
      await panel.locator(".fix-status-error button:enabled").waitFor();
      assert.equal(await panel.locator(".fix-live-indicator").count(), 0);
      const retriedReads = statusReads;
      await page.clock.runFor(11000);
      assert.equal(statusReads, retriedReads);
      failStatus = false;
      await panel
        .getByRole("button", { name: "Retry status", exact: true })
        .click();
      await panel.locator(".fix-live-indicator").waitFor();
      attempts[0].state = "completed";
      attempts[0].publicationPending = true;
      await advancePoll();
      await panel
        .getByRole("heading", { name: "Publishing draft fix", exact: true })
        .waitFor();
      attempts[0].state = "cleaning";
      attempts[0].result = {
        number: 123,
        url: "https://github.com/acme/shop/pull/123",
        state: "draft",
        commit: "a".repeat(40),
      };
      attempts[0].publicationPending = false;
      await advancePoll();
      await panel
        .getByRole("heading", { name: "Fix in progress", exact: true })
        .waitFor();
      await panel.locator(".fix-live-indicator").waitFor();
      assert.equal(
        await panel
          .getByRole("link", { name: "Open pull request", exact: true })
          .count(),
        0,
      );
      attempts[0].state = "completed";
      await advancePoll();
      const pr = panel.getByRole("link", {
        name: "Open pull request",
        exact: true,
      });
      await pr.waitFor();
      assert.equal(
        await pr.getAttribute("href"),
        "https://github.com/acme/shop/pull/123",
      );
      assert.equal(await panel.locator("button,a").count(), 1);
      assert.equal(await panel.locator("dl,.fix-live-indicator").count(), 0);
      const completedReads = statusReads;
      await page.clock.runFor(11000);
      assert.equal(statusReads, completedReads);
      await page.clock.resume();
      await audit("finding-draft");
      attempts[0].state = "failed";
      attempts[0].error = "Could not finish sandbox cleanup.";
      await page.goto("about:blank");
      await page.goto(app.origin + `/#finding/${finding.id}`);
      await panel
        .getByRole("heading", { name: "Fix needs attention", exact: true })
        .waitFor();
      await panel
        .getByRole("alert")
        .filter({ hasText: "Could not finish sandbox cleanup." })
        .waitFor();
      assert.equal(
        await panel
          .getByRole("link", { name: "View fix run", exact: true })
          .count(),
        1,
      );
      attempts[0].state = "blocked";
      attempts[0].error = "Publication needs review.";
      attempts[0].result = undefined;
      attempts[0].publicationPending = true;
      await page.goto("about:blank");
      await page.goto(app.origin + `/#finding/${finding.id}`);
      await panel
        .getByRole("heading", { name: "Fix needs attention", exact: true })
        .waitFor();
      await panel
        .getByRole("alert")
        .filter({ hasText: "Publication needs review." })
        .waitFor();
      assert.equal(await panel.locator(".fix-live-indicator").count(), 0);
      assert.equal(
        await panel
          .getByRole("button", { name: "Retry fix", exact: true })
          .count(),
        0,
      );
      const blockedReads = statusReads;
      await page.clock.runFor(11000);
      assert.equal(statusReads, blockedReads);
      attempts = [
        {
          id: source.id,
          state: "failed",
          createdAt: new Date().toISOString(),
          repair: {
            findingId: finding.id,
            repository: "acme/shop",
            revision: 1,
          },
          error: "The regression still fails.",
        },
      ];
      await page.goto("about:blank");
      await page.goto(app.origin + `/#finding/${finding.id}`);
      await panel
        .getByRole("button", { name: "Retry fix", exact: true })
        .waitFor();
      await audit("finding-failed");
      const endedReads = statusReads;
      await page.clock.runFor(11000);
      assert.equal(statusReads, endedReads);
      await page.goto("about:blank");
      const unmountedReads = statusReads;
      await page.clock.runFor(11000);
      assert.equal(statusReads, unmountedReads);
      await writeFile(
        `${output}/${width}-${theme}-lifecycle.json`,
        JSON.stringify(
          {
            synthetic: true,
            command: "node test/repair-browser.ts",
            checks: [
              "create once with AI icon",
              "cancel discards unsaved settings",
              "active polling",
              "hidden-page pause",
              "status failure and recovery",
              "failed manual status retry remains stopped",
              "publication pending",
              "published PR keeps polling through cleanup",
              "published PR retains cleanup errors",
              "blocked publication stops polling without enabling duplicate retry",
              "draft stops polling",
              "minimal PR action",
              "terminal and unmount stop polling",
              "reduced motion",
            ],
            passed: true,
          },
          null,
          2,
        ),
      );
      settings = repairSettingsSchema.parse({ enabled: false });
      attempts = [];
      await context.close();
    }
  // A slow read must not overlap another poll or restart polling after navigation.
  settings = repairSettingsSchema.parse({
    enabled: true,
    repository: "acme/shop",
  });
  attempts = [
    {
      id: source.id,
      state: "running",
      createdAt: new Date().toISOString(),
      repair: { findingId: finding.id, repository: "acme/shop", revision: 1 },
    },
  ];
  const slow = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await slow.clock.install();
  let hold = false,
    held = 0;
  let arrive!: () => void;
  const arrived = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  await slow.route(`**/api/projects/${project.id}/repairs`, async (route) => {
    if (!hold) return route.continue();
    held++;
    arrive();
    await blocked;
    await route.fulfill({
      json: { settings, attempts, reviewUrl: "#reviews" },
    });
  });
  try {
    await slow.goto(app.origin + `/#finding/${finding.id}`);
    await slow.locator(".fix-live-indicator").waitFor();
    hold = true;
    await slow.clock.runFor(5100);
    // A busy machine can deliver the request a little later.
    const late = setTimeout(arrive, 15000);
    await arrived;
    clearTimeout(late);
    assert.equal(held, 1);
    await slow.clock.runFor(16000);
    assert.equal(held, 1);
    hold = false;
    await slow.evaluate((id) => {
      location.hash = `#agent/${id}`;
    }, agent.id);
    await slow.getByRole("button", { name: /^Automatic fixes/ }).waitFor();
    release();
    await slow.waitForLoadState("networkidle");
    const stoppedReads = statusReads;
    await slow.clock.runFor(16000);
    assert.equal(statusReads, stoppedReads);
    await writeFile(
      `${output}/slow-poll.json`,
      JSON.stringify(
        {
          command: "node test/repair-browser.ts",
          synthetic: true,
          overlappingPolls: false,
          navigationStopsPolling: true,
          passed: true,
        },
        null,
        2,
      ),
    );
  } finally {
    release();
    await slow.close();
  }
} finally {
  await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
console.log(`Passed ${reports.length} repair settings and attempt states.`);
