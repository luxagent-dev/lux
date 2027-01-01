import { rolePermissions } from "../src/workspace-roles.ts";
import { githubSuccess } from "../src/github-success.ts";
import { fixesPageFromQuery } from "../src/github-fixes.ts";
import { releaseCases } from "../scripts/test-cases.mjs";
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
let holdRefresh: Promise<void> | undefined;
const repairs = `/api/projects/${project.id}/repairs`;
const result = `/api/runs/${source.id}`;
const original = app.server.listeners("request")[0] as any;
app.server.removeAllListeners("request");
app.server.on("request", async (req, res) => {
  if (
    holdRefresh &&
    req.method === "GET" &&
    (req.url === repairs || req.url === result)
  )
    await holdRefresh;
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
  if (req.url?.startsWith(repairs)) {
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
  process.env.APP_ORIGIN = app.origin;
  for (const width of [390, 1440]) {
    const page = await browser.newPage({
      viewport: { width, height: width === 390 ? 844 : 960 },
      colorScheme: "dark",
      reducedMotion: "reduce",
    });
    // Stand in for the provider exchange. Use the real start link, return
    // decision and local records. This fixture serves dashboard hashes at /.
    let connected = false;
    await page.route("**/api/deployments/github", (route) =>
      route.fulfill({
        json: {
          installations: connected
            ? [{ installation_id: 42, account_login: "acme" }]
            : [],
        },
      }),
    );
    await page.route("**/api/integrations/github/start**", async (route) => {
      const query = new URL(route.request().url()).searchParams;
      const returnTo = query.get("returnTo") ?? "";
      const destination = await githubSuccess(
        app.store,
        query.get("agentId") ?? undefined,
        returnTo,
        {
          actor: "shop",
          owner: "shop",
          returnTo,
          fixes: fixesPageFromQuery(query),
        },
      );
      connected = true;
      await route.fulfill({
        status: 302,
        headers: { location: destination.href },
      });
    });
    const dialog = page.getByRole("dialog", { name: "Automatic fixes" });
    for (const [kind, id, action, hash] of [
      ["agent", agent.id, /^Automatic fixes/, "#agent/" + agent.id],
      ["finding", finding.id, /^Set up draft fixes$/, "#finding/" + finding.id],
    ] as const) {
      connected = false;
      await page.goto(app.origin + "/" + hash);
      const button = page.getByRole("button", { name: action });
      await button.click();
      const link = dialog.getByRole("link", {
        name: "Choose repositories on GitHub",
      });
      const start = new URL((await link.getAttribute("href"))!, app.origin);
      assert.deepEqual(fixesPageFromQuery(start.searchParams), { kind, id });
      await dialog.getByRole("switch", { name: "Draft fixes" }).click();
      assert.equal(
        await dialog.getByRole("switch", { name: "Draft fixes" }).isChecked(),
        true,
      );
      await link.click();
      await page.waitForURL(app.origin + "/" + hash);
      await dialog
        .locator('select[aria-label="Repository"] option[value="acme/shop"]')
        .waitFor({ state: "attached" });
      assert.equal(await link.count(), 0);
      assert.equal(
        await dialog.getByRole("switch", { name: "Draft fixes" }).isChecked(),
        false,
      );
      await dialog
        .getByRole("button", { name: "Close Automatic fixes", exact: true })
        .click();
      await dialog.waitFor({ state: "hidden" });
      await button.waitFor();
      await page.goto("about:blank");
      await page.goBack();
      await button.waitFor();
      assert.equal(await page.getByRole("dialog").count(), 0);
      await page.reload();
      await button.waitFor();
      assert.equal(await page.getByRole("dialog").count(), 0);
    }
    // The record disappeared while the installation was in progress.
    const removed = app.store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Old checkout",
      }),
    );
    connected = false;
    await page.goto(app.origin + "/#agent/" + removed.id);
    await page.getByRole("button", { name: /^Automatic fixes/ }).click();
    const connect = dialog.getByRole("link", {
      name: "Choose repositories on GitHub",
    });
    await connect.waitFor();
    app.store.remove("agent", removed.id);
    await connect.click();
    await page.waitForURL(app.origin + "/#agents");
    await page.locator(".agent-list-copy .name").first().waitFor();
    assert.equal(await page.getByRole("dialog").count(), 0);

    // Connecting from Reviews still opens Reviews.
    connected = false;
    await page.route("**/api/deployments/github", (route) =>
      route.fulfill({
        json: {
          configured: true,
          rules: [],
          installations: connected
            ? [{ installation_id: 42, account_login: "acme" }]
            : [],
        },
      }),
    );
    await page.route("**/api/deployments/github/repositories?*", (route) =>
      route.fulfill({
        json: {
          repositories: [{ id: 1, full_name: "acme/shop" }],
          hasMore: false,
        },
      }),
    );
    await page.goto(app.origin + "/#reviews");
    await page
      .getByRole("button", { name: "Choose repositories on GitHub" })
      .click();
    await page.waitForURL(app.origin + "/#reviews");
    await page.getByRole("button", { name: /Choose repository/ }).waitFor();
    assert.equal(await page.getByRole("dialog").count(), 0);

    // A company operator can still read the page after losing admin access.
    await page.route("**/api/state", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: {
          ...(await response.json()),
          hosted: true,
          role: "operator",
          permissions: rolePermissions.operator,
        },
      });
    });
    for (const [hash, ready] of [
      ["#agent/" + agent.id, page.locator(".agent-target")],
      [
        "#finding/" + finding.id,
        page.getByRole("heading", { name: finding.title, exact: true }),
      ],
    ] as const) {
      await page.goto(app.origin + "/?github=fixes" + hash);
      await ready.waitFor();
      await page.waitForURL(app.origin + "/" + hash);
      assert.equal(await page.getByRole("dialog").count(), 0);
    }
    await page.close();
  }
  for (const [width, theme] of releaseCases([390, 1440], ["dark"] as const)) {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      colorScheme: theme,
    });
    // A GitHub restart belongs below the page title, with room before the
    // next line of content. Closing it must leave both text columns in place.
    const restart = await context.newPage();
    await restart.route(/\/api\/(reviews|deployments\/github)$/, (route) =>
      route.fulfill({
        json: { configured: true, installations: [], rules: [] },
      }),
    );
    for (const [hash, line] of [
      ["reviews", restart.locator(".connect-room")],
      ["checks", restart.locator(".connect-room")],
      ["agent/" + agent.id, restart.locator(".agent-target")],
    ] as const) {
      await restart.goto(app.origin + "/?github=restart#" + hash);
      if (hash === "reviews" || hash === "checks") {
        const panel = restart.locator(".connect-main");
        const failure = panel.getByRole("alert");
        await failure.getByText("GitHub didn’t connect. Try again.").waitFor();
        const retry = panel.getByRole("button", {
          name: "Choose repositories on GitHub",
        });
        await retry.waitFor();
        const heading = panel.getByRole("heading");
        const before = await heading.boundingBox();
        assert.equal((await retry.boundingBox())!.x, before!.x);
        await restart.goto(app.origin + "/?github=cancelled#" + hash);
        await retry.waitFor();
        assert.equal(await failure.count(), 0);
        assert.equal((await heading.boundingBox())!.x, before!.x);
        continue;
      }
      const notice = restart.locator("[data-connection-restart]");
      const retry = notice.getByRole("button", { name: "Try again" });
      const title = restart.locator(".page-shell h1");
      await retry.waitFor();
      await line.waitFor();
      await restart.evaluate(() => document.fonts.ready);
      const heading = (await title.boundingBox())!;
      const button = (await retry.boundingBox())!;
      const content = (await line.boundingBox())!;
      assert(
        heading.y + heading.height <= (await notice.boundingBox())!.y,
        hash,
      );
      assert.equal(button.x, heading.x, hash);
      assert.equal(Math.round(content.y - button.y - button.height), 12, hash);
      await notice.getByRole("button", { name: "Close notice" }).press("Enter");
      await notice.waitFor({ state: "hidden" });
      assert.equal((await title.boundingBox())!.x, heading.x);
      assert.equal((await line.boundingBox())!.x, content.x);
    }
    await restart.close();
    const page = await context.newPage();
    // React schedules its renders with messages. Hold them to act as a slow page.
    await page.addInitScript(() => {
      const post = MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage = function (message: unknown) {
        const send = () => post.call(this, message);
        if (document.documentElement.hasAttribute("data-slow-render"))
          setTimeout(send, 200);
        else send();
      };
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
      await page
        .getByRole("alertdialog")
        .getByRole("button", { name: "Save settings", exact: true })
        .click();
      return saved;
    };
    await fixes.filter({ hasText: /Off|On/ }).waitFor();
    // The latest result loads above the settings and can move the row.
    await page.getByRole("link", { name: "View result" }).waitFor();
    await page.waitForLoadState("networkidle");
    await fixes.scrollIntoViewIfNeeded();
    const layout = () =>
      page.evaluate(() => {
        const rowTop = document
          .querySelector(".agent-fix-summary")
          ?.getBoundingClientRect().top;
        const sections = [
          ...document.querySelectorAll(
            ".agent-detail-top, .agent-detail-banner, .agent-detail-view section, .verification-settings",
          ),
        ].flatMap((section) => {
          const { top, height } = section.getBoundingClientRect();
          if (!height || (rowTop !== undefined && top >= rowTop)) return [];
          const name =
            section.querySelector("h2")?.textContent ||
            section.getAttribute("aria-label") ||
            section.className;
          return [{ name, top, height }];
        });
        return {
          scrollX,
          scrollY,
          height: document.documentElement.scrollHeight,
          rowTop,
          sections,
        };
      });
    const before = await layout();
    const position = await fixes.boundingBox();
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
      // Full-page captures can briefly shorten the document in Chrome
      // and clamp the page scroll behind a fixed dialog.
      const clip = (await dialog.isVisible())
        ? await dialog.boundingBox()
        : null;
      const path = `${output}/${width}-${theme}-${state}`;
      await page.screenshot({ path: `${path}.png`, fullPage: !clip });
      if (clip) {
        await page.screenshot({ path: `${path}-dialog.png`, clip });
        assert.deepEqual(await layout(), before, state);
      }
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
    // The first Remove button stays mounted but becomes disabled.
    const addFolder = dialog.getByRole("button", { name: "Add folder" });
    await addFolder.press("Enter");
    await dialog.getByRole("textbox", { name: "Folder 2" }).fill("lib");
    await dialog.getByRole("button", { name: "Remove src" }).press("Enter");
    await addFolder.and(page.locator(":focus")).waitFor();
    const folder = dialog.getByRole("textbox", { name: "Folder 1" });
    assert.equal(await folder.inputValue(), "lib");
    await folder.fill("src");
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
      await dialog.getByRole("button", { name: "Decrease time limit" }).click();
    for (let step = 0; step < 2; step++)
      await dialog.getByRole("button", { name: "Decrease cost limit" }).click();
    await dialog.getByText("5 min", { exact: true }).waitFor();
    await dialog.getByText("$0.50", { exact: true }).waitFor();
    // Hold the first settings read after Save. A tab returning to the
    // foreground can refresh the latest result at the same time.
    let release!: () => void;
    holdRefresh = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = (path: string) =>
      page.waitForRequest(
        (request) =>
          request.method() === "GET" &&
          new URL(request.url()).pathname === path,
      );
    const pending = read(repairs);
    try {
      assert.equal((await save()).status(), 200);
      await dialog.waitFor({ state: "hidden" });
      await pending;
      assert.deepEqual(await layout(), before);
      app.store.update("run", source.id, { state: "completed" });
      const latest = read(result);
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await latest;
      assert.deepEqual(await layout(), before);
    } finally {
      release();
      holdRefresh = undefined;
    }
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
    try {
      assert.deepEqual(await fixes.boundingBox(), position);
    } catch (error) {
      console.error(
        "Automatic fixes moved after Save",
        JSON.stringify({ before, after: await layout() }),
      );
      throw error;
    }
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
    const slowRender = (on: boolean) =>
      page.evaluate(
        (on) =>
          document.documentElement.toggleAttribute("data-slow-render", on),
        on,
      );
    await slowRender(true);
    assert.equal((await save()).status(), 409);
    await dialog
      .getByRole("alert")
      .filter({ hasText: "Connect GitHub" })
      .waitFor();
    await dialog
      .getByRole("button", { name: "Save", exact: true })
      .and(page.locator(":enabled:focus"))
      .waitFor();
    await slowRender(false);
    await audit("access-error");
    fail = false;
    // At the maximum, Tab in either direction continues from the stepper.
    const increase = dialog.getByRole("button", {
      name: "Increase time limit",
    });
    const decrease = dialog.getByRole("button", {
      name: "Decrease time limit",
    });
    await increase.focus();
    for (let minute = 5; minute < 20; minute++)
      await page.keyboard.press("Enter");
    await dialog.getByText("20 min", { exact: true }).waitFor();
    assert.ok(await increase.isDisabled());
    await page.keyboard.press("Tab");
    await dialog
      .getByRole("button", { name: "Decrease cost limit" })
      .and(page.locator(":focus"))
      .waitFor();
    await decrease.press("Enter");
    await increase.press("Enter");
    await page.keyboard.press("Shift+Tab");
    await decrease.and(page.locator(":focus")).waitFor();
    // Cancel discards the unsaved change.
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
    const projectSettings = panel.getByRole("button", {
      name: "Project settings",
      exact: true,
    });
    await projectSettings.press("Enter");
    await dialog.getByRole("button", { name: "Increase cost limit" }).click();
    assert.equal((await save()).status(), 200);
    await dialog.waitFor({ state: "hidden" });
    await panel.getByText("$0.75", { exact: true }).waitFor();
    await projectSettings.and(page.locator(":focus")).waitFor();
    const setup = panel.getByRole("button", { name: "Set up draft fixes" });
    for (const next of [setup, projectSettings]) {
      await page.keyboard.press("Enter");
      await dialog.getByRole("switch", { name: "Draft fixes" }).click();
      assert.equal((await save()).status(), 200);
      await dialog.waitFor({ state: "hidden" });
      await next.and(page.locator(":focus")).waitFor();
    }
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
  // Both the original connection and its retry must keep the open record.
  for (const [kind, id, action] of [
    ["agent", agent.id, /^Automatic fixes/],
    ["finding", finding.id, /^Set up draft fixes$/],
  ] as const) {
    const page = await browser.newPage();
    await page.route("**/api/deployments/github", (route) =>
      route.fulfill({ json: { installations: [] } }),
    );
    const hash = "#" + kind + "/" + id;
    await page.goto(app.origin + "/" + hash);
    await page.getByRole("button", { name: action }).click();
    const link = page
      .getByRole("dialog")
      .getByRole("link", { name: "Choose repositories on GitHub" });
    const start = new URL((await link.getAttribute("href"))!, app.origin);
    assert.equal(start.pathname, "/api/integrations/github/start");
    assert.equal(start.searchParams.has("agentId"), false);
    assert.equal(start.searchParams.get("restartFrom"), kind);
    assert.equal(start.searchParams.get("restartId"), id);
    await page.route(start.href, (route) => route.fulfill({ status: 204 }));
    await page.goto(app.origin + "/?github=restart&restartFrom=" + kind + hash);
    await Promise.all([
      page.waitForRequest(start.href),
      page
        .locator("[data-connection-restart]")
        .getByRole("button", { name: "Try again" })
        .click(),
    ]);
    await page.close();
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
