import { checkPage } from "./ui-audit.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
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
        installations: [{ installation_id: 42, account_login: "gholtzap" }],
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
    for (const theme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme: theme,
      });
      const page = await context.newPage();
      await page.goto(app.origin + `/#agent/${agent.id}`);
      await page
        .getByRole("button", { name: "Configure fixes", exact: true })
        .click();
      await page
        .getByRole("heading", { name: "Project fix settings", exact: true })
        .first()
        .waitFor();
      await page.getByRole("button", { name: "Refresh fixes" }).waitFor();
      await page.waitForLoadState("networkidle");
      const audit = async (state: string) => {
        await page.mouse.move(0, 0);
        const report = await checkPage(page, policy);
        reports.push({ width, theme, state, ...report });
        await writeFile(
          `${output}/${width}-${theme}-${state}.json`,
          JSON.stringify(report, null, 2),
        );
        await page.screenshot({
          path: `${output}/${width}-${theme}-${state}.png`,
          fullPage: true,
        });
        assert.deepEqual(report.findings, []);
      };
      await audit("disabled");
      await page
        .getByRole("checkbox", {
          name: "Create draft PRs for new confirmed bugs",
        })
        .check();
      await page.getByLabel("Repository").selectOption("acme/shop");
      await page.getByRole("button", { name: "Build and checks" }).click();
      await page.getByLabel("Check scripts").fill("test, typecheck");
      await page.getByLabel("Minutes per fix").fill("5");
      await page.getByLabel("Projected cost limit per fix (USD)").fill("0.50");
      const savedSettings = page.waitForResponse(
        (response) =>
          response.request().method() === "PUT" &&
          new URL(response.url()).pathname ===
            `/api/projects/${project.id}/repairs`,
      );
      await page.getByRole("button", { name: "Save fix settings" }).click();
      assert.equal((await savedSettings).status(), 200);
      await page
        .locator('.repair-settings button[type="submit"]:enabled')
        .waitFor();
      await page
        .locator(".repair-settings")
        .evaluate((form) => form.scrollIntoView({ block: "start" }));
      assert.equal(settings.enabled, true);
      assert.equal(settings.repository, "acme/shop");
      assert.deepEqual(settings.checkScripts, ["test", "typecheck"]);
      assert.equal(settings.maxMinutes, 5);
      assert.equal(settings.maxCostCents, 50);
      await audit("enabled");
      await page
        .getByRole("combobox", { name: "GitHub account" })
        .selectOption("42");
      await audit("account-selection");
      fail = true;
      await page.getByRole("button", { name: "Save fix settings" }).click();
      await page
        .getByRole("alert")
        .filter({ hasText: "Connect GitHub" })
        .waitFor();
      await audit("access-error");
      fail = false;
      attempts = [
        {
          id: agent.id,
          state: "completed",
          repair: { findingId: project.id, repository: "acme/shop" },
          result: {
            number: 123,
            url: "https://github.com/acme/shop/pull/123",
            state: "draft",
            commit: "a".repeat(40),
          },
        },
      ];
      await page.getByRole("button", { name: "Refresh fixes" }).click();
      await page.getByRole("link", { name: "PR #123" }).waitFor();
      assert.equal(
        await page
          .getByRole("link", { name: "Review fix" })
          .getAttribute("href"),
        "/reviews/acme/shop/pull/123",
      );
      await audit("draft");
      attempts = [];
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "hidden" });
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
      await page.getByLabel("Projected cost limit per fix (USD)").fill("0.75");
      const savedCost = page.waitForResponse(
        (response) =>
          response.request().method() === "PUT" &&
          response.url().endsWith(`/api/projects/${project.id}/repairs`),
      );
      await page
        .getByRole("button", { name: "Save fix settings", exact: true })
        .click();
      await savedCost;
      await page.waitForFunction(
        () =>
          !document.querySelector(
            '#project-fix-settings button[type="submit"]:disabled',
          ),
      );
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "hidden" });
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
        await page.getByLabel("Projected cost limit per fix (USD)").count(),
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
              "unsaved settings preserved",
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
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  await slow.route(`**/api/projects/${project.id}/repairs`, async (route) => {
    if (!hold) return route.continue();
    held++;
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
    await slow.waitForFunction(() => true);
    assert.equal(held, 1);
    await slow.clock.runFor(16000);
    assert.equal(held, 1);
    hold = false;
    await slow.evaluate((id) => {
      location.hash = `#agent/${id}`;
    }, agent.id);
    await slow
      .getByRole("button", { name: "Configure fixes", exact: true })
      .waitFor();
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
  settings = repairSettingsSchema.parse({ enabled: false });
  attempts = [];
  for (const [name, hash] of [
    ["agent", `#agent/${agent.id}`],
    ["finding", `#finding/${finding.id}`],
  ]) {
    const value = await promisify(execFile)(
      "bun",
      [
        "run",
        "--silent",
        "lint:ui",
        "--ready",
        name === "agent" ? ".agent-fix-summary" : ".repair-panel",
        "--json",
      ],
      {
        env: { ...process.env, LUX_UI_URL: app.origin + "/" + hash },
        timeout: 60000,
        maxBuffer: 2_000_000,
      },
    );
    await writeFile(`artifacts/repair/lintapple-${name}.json`, value.stdout);
  }
} finally {
  await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
console.log(`Passed ${reports.length} repair settings and attempt states.`);
