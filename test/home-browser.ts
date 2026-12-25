// Failure cases: Home counts a fixed, closed, or unreported finding as open;
// misses a run paused at its budget or blocked on the user; counts a day in
// the wrong time zone; shows a quiet workspace as needing work; hides the
// first-test form from a new workspace; fails for a company viewer; the
// summary is missing from MCP; or the screen fails the UI policy at phone or
// desktop width in either theme.
// Browser uses the built app and real PostgreSQL handlers. Only identity is
// supplied by this fixture. Evidence: test-results/home/*.png and receipt.json.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { checkPage } from "./ui-audit.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { sessionRequest } from "../src/customer-requests.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { WorkspaceSummary } from "../src/workspace-summary.ts";

const output = "test-results/home";
await mkdir(output, { recursive: true });
const f = await enterpriseFixture("home");
const app = await createLux({
  directory: `${output}/local`,
  worker: false,
  port: 0,
});
process.env.APP_ORIGIN = app.origin;
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const id = () => randomUUID().replaceAll("-", "").slice(0, 12);
const person = (name: string) => {
  const userId = `user_${name}_${id()}`;
  return { userId, email: `${userId}@example.test` };
};
const owner = person("owner");
const quiet = person("quiet");
const fresh = person("fresh");
const admin = person("admin");
const viewer = person("viewer");
const daysAgo = (days: number, hour = 12) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - days);
  date.setUTCHours(hour, 0, 0, 0);
  // Never later than now, so "today" records are not in the future.
  return new Date(Math.min(date.getTime(), Date.now() - 60_000)).toISOString();
};
const checks: string[] = [];
const screenshots: string[] = [];

async function seed(workspace: string) {
  const store = new PostgresStore(workspace, f.pool);
  const set = (recordId: string, data: object) =>
    f.pool.query(
      "UPDATE lux_records SET data=data||$3::jsonb WHERE owner=$1 AND id=$2",
      [workspace, recordId, JSON.stringify(data)],
    );
  const project = await store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://shop.example.test" }),
  );
  const agent = async (name: string) =>
    store.insert(
      "agent",
      agentSchema.parse({
        name,
        task: `Check ${name.toLowerCase()}.`,
        projectId: project.id,
      }),
    );
  const checkout = await agent("Checkout");
  const signIn = await agent("Sign in");
  const search = await agent("Search");
  const run = async (
    from: Awaited<ReturnType<typeof agent>>,
    createdAt: string,
    data: object,
  ) => {
    const record = await store.insert("run", {
      agentId: from.id,
      scheduled: false,
      source: "api",
      model: from.model,
      snapshot: { agent: from, project },
      state: "completed",
      phase: "explore",
      verifierSessionIds: [],
      actions: 12,
      deadline: Date.now() + 60000,
      cleanPasses: 0,
      discoveryVersion: 0,
      ...data,
    } as never);
    await set(record.id, { createdAt });
    return record;
  };
  const first = await run(checkout, daysAgo(10), {
    completedAt: daysAgo(10),
  });
  const second = await run(checkout, daysAgo(3), { completedAt: daysAgo(3) });
  await run(signIn, daysAgo(1), {
    state: "blocked",
    completedAt: daysAgo(1),
    stopReason: "Could not log in with the saved login.",
  });
  await run(search, daysAgo(0), {
    state: "paused",
    budgetPause: {
      at: daysAgo(0),
      maxCostCents: 200,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  });
  await run(checkout, daysAgo(0), { state: "running" });
  const finding = async (
    from: typeof first,
    createdAt: string,
    data: object,
  ) => {
    const record = await store.insert("finding", {
      projectId: project.id,
      runId: from.id,
      title: "Bug",
      impact: "Customers cannot place orders.",
      suggestedFix: "Clear the removed discount.",
      status: "confirmed",
      severity: "medium",
      surface: "https://shop.example.test/cart",
      expected: "Order placed.",
      actual: "Nothing happens.",
      steps: "Place an order.",
      basis: "Observed",
      // The feed only needs evidence to be named; none is read here.
      evidenceIds: [randomUUID()],
      fingerprint: randomUUID(),
      ...data,
    } as never);
    await set(record.id, { createdAt });
    return record;
  };
  const open = await finding(first, daysAgo(10), {
    title: "Discount code blocks checkout",
    severity: "high",
  });
  await finding(second, daysAgo(3), {
    title: "Discount code blocks checkout again",
    status: "duplicate",
    duplicateOf: open.id,
  });
  const fixed = await finding(first, daysAgo(10), {
    title: "Cart total ignores shipping",
  });
  await finding(second, daysAgo(3), {
    title: "Search drops the last result",
    status: "suspected",
    severity: "low",
  });
  // Closed as invalid: it stops being open, and never counts as fixed.
  const closed = await finding(first, daysAgo(5), {
    title: "Footer link is slow",
    queueState: "invalid",
  });
  await set(closed.id, { updatedAt: daysAgo(4) });
  // A report with no impact is not a bug.
  await finding(second, daysAgo(3), {
    title: "Page felt odd",
    status: "suspected",
    impact: "",
  });
  // A fix check passed two days ago, late in the UTC day.
  await run(checkout, daysAgo(2, 23), {
    completedAt: daysAgo(2, 23),
    fixCheck: { findingId: fixed.id },
    fixResult: {
      status: "fixed",
      evidenceId: randomUUID(),
      observedAt: daysAgo(2, 23),
    },
  });
  return { store, checkout, open };
}

async function open(
  identity: { userId: string; email: string },
  width: number,
  colorScheme: "light" | "dark",
  workspace?: string,
) {
  const context = await browser.newContext({
    viewport: { width, height: width === 390 ? 844 : 960 },
    colorScheme,
    reducedMotion: "reduce",
    hasTouch: width === 390,
    timezoneId: "UTC",
  });
  if (workspace)
    await context.addCookies([
      { name: "lux_workspace", value: workspace, url: app.origin },
    ]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const actor = `clerk:${identity.userId}`;
  await page.route("**/api/**", async (route) => {
    const incoming = route.request();
    const request = new Request(incoming.url(), {
      method: incoming.method(),
      headers: await incoming.allHeaders(),
      body: incoming.postData() || undefined,
    });
    let response: Response;
    try {
      response = await sessionRequest(request, actor, (buffered, store) =>
        hostedAPI(buffered, actor, undefined, store, identity),
      );
    } catch (error) {
      response = failure(error);
    }
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    });
  });
  return { context, page, errors };
}

async function audit(page: Page, label: string) {
  const report = await checkPage(page, policy);
  // Text cut by the bottom of the viewport, or under the fixed phone menu,
  // has no background to measure. Measure it again on a viewport tall enough
  // to show the whole page.
  const covered = new Set(
    report.findings
      .filter((finding) =>
        /contrast could not be measured/.test(String(finding.actual)),
      )
      .map((finding) => finding.selector),
  );
  const findings = report.findings.filter(
    (finding) => !covered.has(finding.selector),
  );
  if (covered.size) {
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: size.width, height: 3000 });
    findings.push(
      ...(await checkPage(page, policy)).findings.filter((again) =>
        covered.has(again.selector),
      ),
    );
    await page.setViewportSize(size);
  }
  const screenshot = `${output}/${label}.png`;
  await page.screenshot({ path: screenshot });
  screenshots.push(screenshot);
  assert.deepEqual(findings, [], label);
}

const figure = (page: Page, label: string) =>
  page
    .locator(".home-ledger h4", { hasText: new RegExp(`^${label}$`) })
    .locator(
      "xpath=following-sibling::*[1]//strong | following-sibling::strong[1]",
    )
    .first();

// The busy workspace: two runs wait, four findings need review, one run works.
async function busy(page: Page, label: string, canCreate = true) {
  await page
    .getByRole("heading", { name: "6 things need you", exact: true })
    .waitFor();
  const waiting = page.locator(".home-section", {
    hasText: "Runs waiting on you",
  });
  await waiting.getByText("Paused at its budget").waitFor();
  await waiting.getByRole("meter", { name: "Spent" }).waitFor();
  await waiting.getByRole("link", { name: "Raise budget" }).waitFor();
  await waiting.getByText("Could not log in with the saved login.").waitFor();
  const review = page.locator(".home-section", {
    hasText: "Findings to review",
  });
  // The same list as the Findings page: a fixed bug stays until someone
  // closes its finding.
  assert.equal(await review.locator(".home-row").count(), 4);
  await review.getByText("Seen 2 times").waitFor();
  assert.equal(await review.getByText("Footer link is slow").count(), 0);
  const running = page.locator(".home-section", { hasText: "Running now" });
  assert.equal(await running.locator(".home-row").count(), 1);
  const ledger = page.getByRole("complementary", { name: "Last 30 days" });
  await ledger.getByText("1 high").waitFor();
  await ledger.getByText("1 running now").waitFor();
  await ledger.getByRole("meter", { name: "Spent this month" }).waitFor();
  assert.equal(await figure(page, "Found").innerText(), "4");
  assert.equal(await figure(page, "Fixed").innerText(), "1");
  assert.equal(
    await page.getByRole("button", { name: "Create agent" }).isEnabled(),
    canCreate,
  );
  await audit(page, label);
}

try {
  const personal = await seed(`clerk:${owner.userId}`);

  // The API and MCP report the same numbers, by UTC day.
  const api = await f.call(owner.userId, "/summary?timeZone=UTC");
  assert.equal(api.status, 200);
  const summary = api.data as WorkspaceSummary;
  assert.equal(summary.days.length, 30);
  assert.equal(summary.openBugs, 2);
  assert.equal(summary.openHigh, 1);
  const day = (ago: number) => summary.days.at(-1 - ago)!;
  assert.deepEqual(
    [10, 5, 4, 3, 2, 0].map((ago) => day(ago).open),
    [2, 3, 2, 3, 2, 2],
  );
  assert.deepEqual(
    [10, 5, 3, 2].map((ago) => [day(ago).found, day(ago).fixed]),
    [
      [2, 0],
      [1, 0],
      [1, 0],
      [0, 1],
    ],
  );
  assert.equal(
    summary.days.reduce((sum, item) => sum + item.runs, 0),
    6,
  );
  // An hour before midnight UTC is the next day in Tokyo.
  const tokyo = (await f.call(owner.userId, "/summary?timeZone=Asia%2FTokyo"))
    .data as WorkspaceSummary;
  const fixedDay = tokyo.days.find((item) => item.fixed)!.date;
  assert(fixedDay > summary.days.find((item) => item.fixed)!.date);
  assert.equal(
    (await f.call(owner.userId, "/summary?timeZone=Mars%2FBase")).status,
    400,
  );
  const tool = await callCustomerTool(
    "lux_get_summary",
    { query: { timeZone: "UTC" } },
    { id: "fixture", owner: `clerk:${owner.userId}`, scopes: ["read"] },
    undefined,
    (request, actor, access) =>
      hostedAPI(request, actor, access, personal.store),
  );
  assert.match(JSON.stringify(tool.content), /openBugs\\?":2/);
  checks.push("summary-api", "summary-time-zone", "summary-mcp");

  // A company workspace: the viewer reads Home but cannot create an agent,
  // and a billing member cannot read bug numbers.
  const company = (
    await f.call(admin.userId, "/workspaces", "POST", { name: "Northwind" })
  ).data.owner as string;
  const join = async (member: typeof viewer, role: string) => {
    const invitation = await f.call(
      admin.userId,
      "/workspace/invitations",
      "POST",
      { email: member.email, role },
      company,
    );
    assert.equal(invitation.status, 201);
    assert.equal(
      (
        await f.call(member.userId, "/workspace/invitations/accept", "POST", {
          token: invitation.data.token,
        })
      ).status,
      200,
    );
  };
  await join(viewer, "viewer");
  const billing = person("billing");
  await join(billing, "billing");
  await seed(company);
  assert.equal(
    (await f.call(viewer.userId, "/summary", "GET", undefined, company)).data
      .openBugs,
    2,
  );
  assert.equal(
    (await f.call(billing.userId, "/summary", "GET", undefined, company))
      .status,
    403,
  );
  assert.equal(
    (await f.call(person("stranger").userId, "/summary")).data.openBugs,
    0,
  );
  checks.push("company-roles");

  // A workspace where nothing waits: one agent, one clean run.
  const quietStore = new PostgresStore(`clerk:${quiet.userId}`, f.pool);
  const quietProject = await quietStore.insert(
    "project",
    projectSchema.parse({ name: "Docs", origin: "https://docs.example.test" }),
  );
  const quietAgent = await quietStore.insert(
    "agent",
    agentSchema.parse({
      name: "Docs search",
      task: "Search the docs.",
      projectId: quietProject.id,
    }),
  );
  await quietStore.insert("run", {
    agentId: quietAgent.id,
    scheduled: false,
    source: "api",
    model: quietAgent.model,
    snapshot: { agent: quietAgent, project: quietProject },
    state: "completed",
    phase: "explore",
    verifierSessionIds: [],
    actions: 4,
    deadline: Date.now() + 60000,
    cleanPasses: 0,
    discoveryVersion: 0,
    completedAt: new Date().toISOString(),
  } as never);

  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      const state = `${width}-${colorScheme}`;
      // Home is the first page of a personal workspace.
      const mine = await open(owner, width, colorScheme);
      await mine.page.goto(app.origin);
      await busy(mine.page, `personal-${state}`);
      assert.equal(new URL(mine.page.url()).hash, "#home");
      if (state === "1440-light") {
        // Each row leads to the thing it names.
        await mine.page
          .locator(".home-mirror-day")
          .nth(27)
          .hover({ force: true });
        await mine.page.getByText(/· 0 found · 1 fixed · 1 run$/).waitFor();
        await mine.page
          .getByRole("link", { name: "Review", exact: true })
          .first()
          .click();
        await mine.page.waitForURL(/#finding\//);
        await mine.page.goBack();
        await mine.page
          .getByRole("heading", { name: "6 things need you", exact: true })
          .waitFor();
        checks.push("rows-link", "chart-hover");
      }
      assert.deepEqual(mine.errors, []);
      await mine.context.close();

      const member = await open(viewer, width, colorScheme, company);
      await member.page.goto(app.origin);
      await busy(member.page, `company-viewer-${state}`);
      assert.deepEqual(member.errors, []);
      await member.context.close();

      const calm = await open(quiet, width, colorScheme);
      await calm.page.goto(app.origin);
      await calm.page
        .getByRole("heading", { name: "Nothing needs you", exact: true })
        .waitFor();
      await calm.page.getByText("No runs are scheduled.").waitFor();
      const latest = calm.page.locator(".home-section", {
        hasText: "Latest runs",
      });
      await latest.getByText("Docs search").waitFor();
      assert.equal(await figure(calm.page, "Open bugs").innerText(), "0");
      assert.equal(await calm.page.getByText("Runs waiting on you").count(), 0);
      await audit(calm.page, `quiet-${state}`);
      await calm.context.close();

      // A new workspace starts with its first test, not an empty dashboard.
      const first = await open(fresh, width, colorScheme);
      await first.page.goto(app.origin);
      await first.page
        .getByRole("heading", { name: "Home", exact: true })
        .waitFor();
      assert.equal(await first.page.locator(".home-ledger").count(), 0);
      await first.page.getByRole("textbox").first().waitFor();
      await audit(first.page, `new-${state}`);
      await first.context.close();
    }
  checks.push("personal", "company-viewer", "quiet", "new-workspace");
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command:
          "LUX_TEST_DATABASE_URL=<disposable PostgreSQL> node test/home-browser.ts",
        checks,
        screenshots,
        passed: true,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  await f.close();
}
