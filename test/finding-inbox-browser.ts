import { copyMediaFixture } from "./media-fixture.ts";
// Real browser -> hosted handlers -> isolated PostgreSQL. Failures: stale searches,
// leaked reader state, lost filter drafts, unsafe closure, partial bulk success,
// duplicate writes on retry, dialog focus, and a suggested-fix filter that
// shows findings without a fix or is lost on reload. Phone layout has a
// separate smoke.
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Pool } from "pg";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { seedRunState } from "./run-fixture.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import {
  checkRowEdges,
  openFindingsMenu,
  pickInFindingsMenu,
  pickInRowMenu,
} from "./findings-page.ts";
import { hostedAPI, csrf, failure } from "../src/hosted-api.ts";
const url = process.env.LUX_TEST_DATABASE_URL;
assert(url && new URL(url).pathname.startsWith("/lux_test_"));
const admin = new Pool({ connectionString: url });
const schema = `inbox_${randomUUID().replaceAll("-", "")}`;
await admin.query(`CREATE SCHEMA ${schema}`);
const scoped = new URL(url);
scoped.searchParams.set("options", `-c search_path=${schema}`);
const pool = new Pool({ connectionString: scoped.href });
await migrate(pool);
const reader = `user_${randomUUID()}`,
  owner = `clerk:${reader}`;
const store = new PostgresStore(owner, pool);
const directory = await mkdtemp(join(tmpdir(), "lux-inbox-"));
process.env.OPENAI_API_KEY = "offline-synthetic";
process.env.LUX_CSRF_SECRET = randomBytes(32).toString("hex");
const app = await createLux({ directory, worker: false, port: 0 });
process.env.APP_ORIGIN = app.origin;
const browser = await chromium.launch();
const output = "test-results/finding-inbox";
await mkdir(output, { recursive: true });
const receipts: string[] = [];
let failAssignment = "",
  failSearch = false;
const updates: string[] = [];
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({
      name: "Fieldwork",
      origin: "https://fieldwork.example",
    }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id, name: "Checkout" }),
  );
  const run = await app.runner.startRun(agent.id);
  await seedRunState(app.store, run.id, "completed");
  await copyMediaFixture("recording.mp4", join(directory, "clip.mp4"));
  const clip = await readFile(join(directory, "clip.mp4"));
  const evidence = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "agent_artifact",
    contextId: run.id,
    action: { action: "Checkout recording" },
    observation: {
      hasRecording: true,
      recording: { mediaType: "video/mp4", data: clip.toString("base64") },
    },
  });
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const titles = [
    "Discount prevents customers from placing an order",
    "Saved address disappears during checkout",
    "Order history shows the wrong total",
  ];
  const findings = titles.map((title, i) =>
    app.store.insert("finding", {
      projectId: project.id,
      runId: run.id,
      title,
      surface: `https://fieldwork.example/${i === 2 ? "orders/1042" : "checkout"}`,
      impact: [
        "Removing a discount leaves checkout blocked, even when the cart is valid.",
        "Returning customers have to enter their delivery address again.",
        "The order summary shows the total before the discount was applied.",
      ][i],
      // The third finding has no suggested fix yet.
      suggestedFix:
        i === 2
          ? ""
          : "Use the saved checkout values when validating the order.",
      severity: i === 0 ? "high" : "medium",
      expected: "The saved checkout values are retained.",
      actual: "Checkout rejects the saved values.",
      steps: "Open checkout, change the saved values, and place the order.",
      basis: "Checkout permits changing these values.",
      verification: "Reproduced in a fresh session.",
      status: "confirmed",
      evidenceIds: [evidence.id],
      fingerprint: `inbox-${i}`,
    }),
  );
  for (const [index, finding] of findings.entries()) {
    const created = new Date(index === 2 ? yesterday : Date.now());
    created.setHours(
      index === 0 ? 10 : index === 1 ? 9 : 16,
      index === 0 ? 29 : index === 1 ? 42 : 18,
      0,
      0,
    );
    app.store.db
      .prepare(
        "UPDATE records SET data=json_set(data,'$.createdAt',?,'$.updatedAt',?) WHERE id=?",
      )
      .run(created.toISOString(), created.toISOString(), finding.id);
  }
  for (const kind of [
    "project",
    "agent",
    "run",
    "evidence",
    "finding",
  ] as const)
    for (const record of app.store.list(kind))
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [owner, kind, record.id, JSON.stringify(record)],
      );
  const original = app.server.listeners("request")[0]!;
  app.server.removeAllListeners("request");
  app.server.on("request", async (req, res) => {
    const path = new URL(req.url || "/", app.origin).pathname;
    if (!path.startsWith("/api/findings"))
      return (original as (r: typeof req, s: typeof res) => void)(req, res);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let response: Response;
    const updating = req.method === "PUT" && path.endsWith("/queue");
    if (updating) updates.push(path);
    if (
      (failSearch &&
        path.endsWith("/search") &&
        Buffer.concat(chunks).includes('"missing"')) ||
      (updating && path.includes(failAssignment) && failAssignment)
    ) {
      failSearch = false;
      failAssignment = "";
      response = Response.json(
        { error: "Temporarily unavailable." },
        { status: 503 },
      );
    } else {
      try {
        response = await hostedAPI(
          new Request(app.origin + req.url, {
            method: req.method,
            headers: {
              ...Object.fromEntries(
                Object.entries(req.headers).filter(
                  ([, v]) => typeof v === "string",
                ) as [string, string][],
              ),
              origin: app.origin,
              "x-lux-csrf": csrf(owner),
            },
            body: ["GET", "HEAD"].includes(req.method || "GET")
              ? undefined
              : Buffer.concat(chunks),
          }),
          owner,
          undefined,
          store,
        );
      } catch (cause) {
        response = failure(cause);
      }
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  const width = 1440;
  await pool.query(
    "UPDATE lux_records SET data=data - 'readBy' - 'assigneeId' - 'queueState' - 'priority' WHERE owner=$1 AND kind='finding'",
    [owner],
  );
  const page = await browser.newPage({
    viewport: { width, height: 960 },
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(app.origin + "/#findings");
  await page.getByText(titles[0]!, { exact: true }).first().waitFor();
  await page.getByRole("heading", { name: "Findings", exact: true }).waitFor();
  await pickInFindingsMenu(page, "Queue settings");
  const settings = page.getByRole("dialog", {
    name: "Finding queue settings",
    exact: true,
  });
  await settings.waitFor();
  await settings.getByRole("button", { name: "Done", exact: true }).click();
  await settings.waitFor({ state: "detached" });
  await pickInFindingsMenu(page, "Notifications");
  const inbox = page.getByRole("dialog", {
    name: "Notifications",
    exact: true,
  });
  await inbox.getByText("No notifications yet.", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await inbox.waitFor({ state: "detached" });
  // The dialog returns the focus on the next frame. Pressing a key before that
  // would open it again.
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  assert.match(
    (await page.evaluate(() =>
      document.activeElement?.getAttribute("aria-label"),
    )) || "",
    /^Filter and view/,
  );
  assert.equal(
    await page
      .getByRole("button", { name: "New investigation", exact: true })
      .count(),
    0,
  );
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
    false,
  );
  // Read, unread and picked rows all start their titles on one line.
  const { edge, unread } = await checkRowEdges(page);
  assert(unread.every(Boolean), "Every finding starts unread");
  // The list is narrow beside a finding and as wide as the window on its own.
  const windowSize = page.viewportSize()!;
  for (const width of [800, 1024, 1920]) {
    await page.setViewportSize({ ...windowSize, width });
    // The list can load again at a new width.
    await page.locator(".finding-list-row[data-finding-id]").nth(2).waitFor();
    await checkRowEdges(page);
    const first = page.locator(".finding-list-row").first();
    await first.hover();
    await checkRowEdges(page);
    await first.getByRole("button", { name: /^Actions for/ }).focus();
    await checkRowEdges(page);
  }
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.mouse.move(0, 0);
  await page.setViewportSize(windowSize);
  await page.locator(".finding-list-row[data-finding-id]").nth(2).waitFor();
  await pickInFindingsMenu(page, "More filters");
  assert.equal(
    await page.getByLabel("Filter by project", { exact: true }).count(),
    1,
  );
  const severity = page.getByLabel("Filter by severity", { exact: true });
  await severity.click();
  await page.getByRole("option", { name: "High", exact: true }).click();
  await page.keyboard.press("Escape");
  await pickInFindingsMenu(page, "More filters");
  assert.equal(await severity.innerText(), "All severities");
  await severity.click();
  await page.getByRole("option", { name: "High", exact: true }).click();
  await page
    .getByRole("button", { name: "Apply filters", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Remove severity filter: High", exact: true })
    .waitFor();
  await page.waitForFunction(
    () => document.querySelectorAll(".finding-list-row").length === 1,
  );
  await page
    .getByRole("button", { name: "Remove severity filter: High", exact: true })
    .click();
  await page.waitForFunction(
    () => document.querySelectorAll(".finding-list-row").length === 3,
  );
  const first = page.locator(`[data-finding-id="${findings[0]!.id}"]`);
  // Opening a finding marks it read; the list shows it read on return.
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/read") && r.ok()),
    first.getByRole("link", { name: titles[0], exact: true }).click(),
  ]);
  await page.locator(".queue-detail-card").waitFor();
  await page.goBack();
  await page.waitForFunction(
    (id) =>
      document
        .querySelector(`[data-finding-id="${id}"]`)
        ?.getAttribute("data-read") === "true",
    findings[0]!.id,
  );
  assert((await store.get("finding", findings[0]!.id)).readBy?.[reader]);
  assert.deepEqual((await checkRowEdges(page, edge)).unread.toSorted(), [
    false,
    true,
    true,
  ]);
  assert.equal(
    (await store.get("finding", findings[0]!.id)).queueState,
    undefined,
  );
  await pickInFindingsMenu(page, "More filters");
  await page
    .getByRole("checkbox", { name: "Unread only", exact: true })
    .check();
  await page
    .getByRole("button", { name: "Apply filters", exact: true })
    .click();
  await page.waitForFunction(
    () => document.querySelectorAll(".finding-list-row").length === 2,
  );
  const secondRead = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/findings/${findings[1]!.id}/read`) &&
      response.ok(),
  );
  await page
    .locator(`[data-finding-id="${findings[1]!.id}"]`)
    .getByRole("link", { name: titles[1], exact: true })
    .click();
  await secondRead;
  await page.locator(".queue-detail-card").waitFor();
  await page.goBack();
  // It stays, read, in the list it was opened from.
  await page
    .locator(`[data-finding-id="${findings[1]!.id}"][data-read="true"]`)
    .waitFor();
  assert.equal(await page.locator(".finding-list-row").count(), 2);
  await page
    .getByRole("button", { name: "Remove unread filter", exact: true })
    .click();
  await page.waitForFunction(
    () => document.querySelectorAll(".finding-list-row").length === 3,
  );
  // Findings with a suggested fix: the filter narrows the list, survives a
  // reload through the address, and can be removed.
  await pickInFindingsMenu(page, "More filters");
  await page
    .getByRole("checkbox", { name: "Has a suggested fix", exact: true })
    .check();
  await page.screenshot({ path: `${output}/suggested-fix-filter.png` });
  await page
    .getByRole("button", { name: "Apply filters", exact: true })
    .click();
  await page.waitForFunction(
    () => document.querySelectorAll(".finding-list-row").length === 2,
  );
  assert.equal(
    await page.locator(`[data-finding-id="${findings[2]!.id}"]`).count(),
    0,
  );
  await page.waitForFunction(() =>
    window.location.hash.includes("actionableOnly=true"),
  );
  await page.reload();
  await page.waitForFunction(
    () => document.querySelectorAll(".finding-list-row").length === 2,
  );
  await page.screenshot({ path: `${output}/suggested-fix-list.png` });
  await page
    .getByRole("button", {
      name: "Remove has a suggested fix filter",
      exact: true,
    })
    .click();
  await page.waitForFunction(
    () => document.querySelectorAll(".finding-list-row").length === 3,
  );
  receipts.push(
    "Has a suggested fix: 3 findings narrowed to 2, kept after reload, restored to 3 when removed.",
  );
  const forbidden = await page.request.put(
    `${app.origin}/api/findings/${findings[0]!.id}/queue`,
    { data: { state: "fixed" } },
  );
  assert.equal(forbidden.status(), 409);
  await pickInFindingsMenu(page, "Done");
  await page.getByText("No done findings yet.", { exact: true }).waitFor();
  await pickInFindingsMenu(page, "Assigned to me");
  await page
    .getByText("No open findings are assigned to you.", { exact: true })
    .waitFor();
  await page
    .getByRole("button", { name: "Stop showing assigned to me", exact: true })
    .click();
  await page.getByText(titles[0]!, { exact: true }).first().waitFor();

  await pickInFindingsMenu(page, "Select findings");
  await page.getByLabel(`Select ${titles[0]}`, { exact: true }).waitFor();
  await checkRowEdges(page, edge);
  await page.getByLabel(`Select ${titles[0]}`, { exact: true }).check();
  await page.getByLabel(`Select ${titles[1]}`, { exact: true }).check();
  failAssignment = findings[1]!.id;
  const before = updates.length;
  await page.getByRole("button", { name: "Assign", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByLabel("Assignee", { exact: true })
    .click();
  await page
    .getByRole("option", { name: "Workspace owner", exact: true })
    .click();
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await page.getByText(/1 updated.*1 could not/).waitFor();
  assert.equal(
    (await store.get("finding", findings[0]!.id)).assigneeId,
    reader,
  );
  assert.equal(
    (await store.get("finding", findings[1]!.id)).assigneeId,
    undefined,
  );
  await page.getByRole("button", { name: "Retry failed", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[role="dialog"]'));
  assert.equal(
    (await store.get("finding", findings[1]!.id)).assigneeId,
    reader,
  );
  assert.equal(updates.length - before, 3);
  await page.getByLabel(`Select ${titles[2]}`, { exact: true }).check();
  await page.getByRole("button", { name: "Mark read", exact: true }).click();
  await page.waitForFunction(
    (id) =>
      document
        .querySelector(`[data-finding-id="${id}"]`)
        ?.getAttribute("data-read") === "true",
    findings[2]!.id,
  );
  assert((await store.get("finding", findings[2]!.id)).readBy?.[reader]);
  assert.equal(
    (await store.get("finding", findings[2]!.id)).queueState,
    undefined,
  );
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await pickInFindingsMenu(page, "Assigned to me");
  await page.waitForFunction(
    () => document.querySelectorAll(".finding-list-row").length === 2,
  );
  // The address the list wrote opens the same list again.
  await page.waitForURL(/assignedToMe=true/);
  await page.reload();
  await page.waitForFunction(
    () => document.querySelectorAll(".finding-list-row").length === 2,
  );
  await pickInFindingsMenu(page, "Open");
  failSearch = true;
  await page.goto(app.origin + "/#findings?search=missing");
  await page.getByText("Temporarily unavailable.", { exact: true }).waitFor();
  await page
    .getByRole("button", { name: "Retry findings", exact: true })
    .click();
  await page
    .getByText("No findings match these filters.", { exact: true })
    .waitFor();
  await page
    .getByRole("button", { name: "Clear search and filters", exact: true })
    .click();
  await page.getByText(titles[0]!, { exact: true }).first().waitFor();
  await pickInRowMenu(page, first, "Manage…");
  assert(
    await page
      .getByRole("button", { name: "Save changes", exact: true })
      .isDisabled(),
  );

  await page.keyboard.press("Escape");
  await page.screenshot({
    path: `${output}/triage-complete.png`,
    fullPage: true,
  });
  assert.equal(
    (
      await page.request.put(
        `${app.origin}/api/findings/${findings[2]!.id}/queue`,
        { data: { state: "invalid", reason: "Expected for archived orders" } },
      )
    ).status(),
    200,
  );
  await pickInFindingsMenu(page, "Done");
  const closed = page.locator(
    `[data-finding-id="${findings[2]!.id}"][data-closed]`,
  );
  await closed.waitFor();
  await page.screenshot({ path: `${output}/done.png`, fullPage: true });
  await page.request.put(
    `${app.origin}/api/findings/${findings[2]!.id}/queue`,
    { data: { state: "triage", reason: "Reopened for the phone check" } },
  );
  assert.deepEqual(errors, []);
  receipts.push(
    `${width}px: real hosted filtering, assigned-to-me, read persistence, draft cancellation, partial bulk failure and retry, search recovery and focus passed.`,
  );
  await page.close();
  const phone = await browser.newPage({
    viewport: { width: 390, height: 844 },
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  // Findings is the home page, and old Fixes links open it.
  for (const path of ["/", "/#feed"]) {
    await phone.goto(app.origin + path);
    await phone.getByText(titles[0]!, { exact: true }).first().waitFor();
  }
  const mobileNav = phone.getByRole("navigation", {
    name: "Mobile navigation",
  });
  await mobileNav
    .getByRole("link", { name: "Findings", exact: true })
    .waitFor();
  assert.equal(
    await mobileNav.getByRole("link", { name: "Fixes", exact: true }).count(),
    0,
  );
  await phone
    .locator(".mobile-topbar .workspace-switcher")
    .waitFor({ state: "visible" });
  const phoneEdges = await checkRowEdges(phone);
  assert.deepEqual(phoneEdges.unread.toSorted(), [false, false, false]);
  const menu = await openFindingsMenu(phone);
  for (const name of ["Select findings", "Export CSV", "Notifications"])
    await menu.getByRole("menuitem", { name, exact: true }).waitFor();
  await phone.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  assert(
    await phone.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await phone.screenshot({ path: `${output}/phone-header.png` });
  await phone.close();
  receipts.push(
    "390px: every title keeps one left edge, and the workspace menu, Select, Export CSV and Notifications stay in reach without horizontal overflow.",
  );
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "LUX_TEST_DATABASE_URL=disposable node --import ./test/offline-openai.ts test/finding-inbox-browser.ts",
        source:
          "Browser to real hosted handlers and isolated PostgreSQL; synthetic recording; no paid providers.",
        receipts,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
  await rm(directory, { recursive: true, force: true });
}
