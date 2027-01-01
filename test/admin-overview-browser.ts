import { nextReady } from "./next-ready.ts";
// Real Next production server, Clerk verifier, PostgreSQL and Chromium.
// Axiom (test/axiom-fixture.ts) and GitHub (test/github-runs-fixture.ts) are the
// only stand-ins: no paid or external calls.
// Leaves screenshots and a receipt in test-results/admin-overview/.
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import assert from "node:assert/strict";
import { lookup } from "node:dns/promises";
import { spawn } from "node:child_process";
import {
  randomBytes,
  randomUUID,
  generateKeyPairSync,
  sign,
} from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";
import { chromium, type BrowserContext, type Page } from "playwright";
import { migrate } from "../scripts/migrate.ts";
import { readCiRuns, saveSourceLines } from "../src/ci-runs.ts";
import { PostgresStore } from "../src/postgres.ts";
import { testPort } from "./test-port.ts";

const clerk = clerkBuildFixture();
const url = process.env.LUX_TEST_DATABASE_URL;
assert(
  url && /^\/lux_test_[a-z0-9_]+$/.test(new URL(url).pathname),
  "Set LUX_TEST_DATABASE_URL to a disposable test database.",
);
const artifacts = resolve("test-results/admin-overview");
await mkdir(artifacts, { recursive: true });
const state = resolve(artifacts, "axiom-state.json");
// What a green status may claim: only what the checks cover.
const HEALTHY = "Site, API, MCP and sign-in checks pass.";
const scenario = (mode: "healthy" | "failing" | "silent") =>
  writeFile(state, JSON.stringify({ mode }));
await scenario("healthy");
// GitHub has two release checks Lux has not saved, one that it has, and a
// diagnostic run that is not a release check.
const githubState = resolve(artifacts, "github-state.json");
await writeFile(`${githubState}.log`, "");
const checkedAt = Date.parse("2027-01-04T10:00:00Z");
const [shipped, unshipped] = ["a".repeat(40), "b".repeat(40)];
const at = (seconds: number) =>
  new Date(checkedAt + seconds * 1000).toISOString();
const releaseCheck = (id: number, title: string, start: number) => ({
  id,
  display_title: title,
  conclusion: "success",
  run_started_at: at(start),
});
const job = (start: number, end: number, conclusion = "success") => ({
  conclusion,
  started_at: at(start),
  completed_at: at(end),
});
const github = {
  mode: "ok",
  runs: [
    releaseCheck(90000000003, `Diagnose release ${shipped}`, 9000),
    releaseCheck(90000000002, `Integrate ${unshipped} attempt 1`, 3600),
    releaseCheck(90000000001, `Integrate ${shipped} attempt 2`, 0),
    releaseCheck(
      40532092092,
      `Integrate ${"5c83012dd0cc1945e978e4b4766e5cc0ede60a4e"}`,
      -9e6,
    ),
  ],
  jobs: {
    // 5 minutes from the first start to the last end, 9 minutes of jobs.
    90000000001: [job(5, 245), job(5, 305), job(5, 5, "skipped")],
    90000000002: [job(3605, 3965)],
  },
};
const githubAnswers = (mode: "ok" | "refused") =>
  writeFile(githubState, JSON.stringify({ ...github, mode }));
await githubAnswers("ok");

const pool = new Pool({ connectionString: url });
await migrate(pool);
const adminId = `user_token_journey_${randomUUID()}`;
const userId = `user_token_other_${randomUUID()}`;
// Runs from the last hour for the runs chart: two failed, one in progress.
for (let index = 0; index < 14; index++)
  await pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
    [
      `clerk:${userId}`,
      randomUUID(),
      {
        // Failed without a Lux problem, so the page still reports all is well.
        ...(index === 3 || index === 9
          ? { state: "failed", stopReason: "Check inconclusive" }
          : { state: "completed" }),
        createdAt: new Date(Date.now() - (index * 4 + 2) * 60000).toISOString(),
        // The newest successful run ended 10 minutes ago.
        completedAt: new Date(
          Date.now() - (index * 4 + 10) * 60000,
        ).toISOString(),
      },
    ],
  );
// Older runs that are not doing work: one ended blocked, one blocked run waits
// for input, one is paused. Only the running one is in progress.
const old = new Date(Date.now() - 2 * 86400000).toISOString();
for (const data of [
  { state: "running" },
  { state: "blocked", completedAt: old },
  { state: "blocked" },
  { state: "paused" },
])
  await pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
    [
      `clerk:${userId}`,
      randomUUID(),
      {
        ...data,
        createdAt: old,
        // Reconciled this minute, as the cron does for live runs.
        nativeLastReconciledAt: new Date().toISOString(),
      },
    ],
  );
// A fresh reconciliation pass, as the minute cron records in production.
const reconciled = () =>
  pool.query(`INSERT INTO lux_reconciliation_health(id,started_at,completed_at,failures)
    VALUES('dispatch',now(),now(),0) ON CONFLICT(id) DO UPDATE SET started_at=now(),completed_at=now(),failures=0`);
await reconciled();

const secret = randomBytes(32).toString("hex");
const port = await testPort();
const origin = `http://localhost:${port}`;
const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
function sessionToken(sub: string) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT", kid: "local-test" }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      v: 2,
      sub,
      sid: `sess_${sub}`,
      iss: clerk.issuer,
      azp: origin,
      // Clerk refuses a token that is older than the sign-in time in the cookie.
      // Tests read that time just after this, perhaps in the next second.
      iat: now + 1,
      nbf: now - 5,
      exp: now + 600,
      sts: "active",
      fva: [0, -1],
    }),
  ).toString("base64url");
  const data = `${header}.${payload}`;
  return `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`;
}
const encryptionKey = randomBytes(32).toString("base64");
const child = spawn(
  process.execPath,
  [
    "--import",
    "./test/openai-fixture.ts",
    "--import",
    "./test/axiom-fixture.ts",
    "--import",
    "./test/github-runs-fixture.ts",
    "node_modules/next/dist/bin/next",
    "start",
    "-p",
    String(port),
    "-H",
    "localhost",
  ],
  {
    env: {
      ...process.env,
      DATABASE_URL: url,
      LUX_RUNTIME_DATABASE_URL: "",
      LUX_MIGRATION_DATABASE_URL: "",
      OPENAI_API_KEY: "local-test-not-real",
      S3_BUCKET: process.env.S3_BUCKET || "lux-test",
      AWS_REGION: "us-east-1",
      LUX_CSRF_SECRET: secret,
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: clerk.publishableKey,
      LUX_DEPLOYMENT_ID: clerk.deploymentId,
      CLERK_SECRET_KEY: "sk_live_local_only",
      CLERK_WEBHOOK_SIGNING_SECRET:
        "whsec_" + Buffer.alloc(32, 3).toString("base64"),
      CLERK_JWT_KEY: publicKey
        .export({ type: "spki", format: "pem" })
        .toString(),
      APP_ORIGIN: origin,
      LUX_OPERATOR_USER_IDS: adminId,
      AXIOM_QUERY_TOKEN: "local-query-only",
      LUX_LOG_PROJECT_ID: "prj_localAdmin",
      LUX_TEST_AXIOM_STATE: state,
      LUX_TEST_GITHUB_STATE: githubState,
      LUX_ENCRYPTION_KEY: encryptionKey,
      CRON_SECRET: randomBytes(32).toString("hex"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
// Browser launch and server startup run together. Check both inside cleanup.
const startup = nextReady(child, origin).catch((error: Error) => error);
const loopback = (await lookup("localhost")).address;
const browser = await chromium.launch({
  headless: true,
  args: [
    `--host-resolver-rules=MAP localhost ${loopback.includes(":") ? `[${loopback}]` : loopback}`,
  ],
});
const receipt: {
  command: string;
  origin: string;
  steps: { step: string; result: string }[];
  screenshots: string[];
} = {
  command: "node test/admin-overview-browser.ts",
  origin,
  steps: [],
  screenshots: [],
};
const passed = (step: string, result: string) => {
  receipt.steps.push({ step, result });
  console.log(`ok - ${step}: ${result}`);
};
const cookies = (sub: string) => ({
  cookie: `__client_uat=${Math.floor(Date.now() / 1000)}; __session=${sessionToken(sub)}`,
});
async function context(
  sub: string,
  options: Parameters<typeof browser.newContext>[0] = {},
) {
  const created = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 2,
    colorScheme: "dark",
    ...options,
  });
  // The browser SDK needs a real Clerk instance; the server verifier does not.
  await created.route(`${clerk.issuer}/**`, (route) => route.abort());
  // Read before the session is signed. Clerk sends a browser to its own site
  // when the session is older than this.
  const signedInAt = String(Math.floor(Date.now() / 1000));
  await created.addCookies([
    {
      name: "__session",
      value: sessionToken(sub),
      url: origin,
      httpOnly: true,
      sameSite: "Lax",
    },
    {
      name: "__client_uat",
      value: signedInAt,
      url: origin,
    },
  ]);
  return created;
}
const errors: string[] = [];
function watch(page: Page) {
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      !/clerk|Failed to load resource/i.test(message.text())
    )
      errors.push(message.text());
  });
}
async function shot(page: Page, name: string, fullPage = false) {
  const file = resolve(artifacts, `${name}.png`);
  await page.mouse.move(0, 0);
  await page.screenshot({ path: file, fullPage });
  receipt.screenshots.push(file);
}
const headline = (page: Page) => page.locator(".overview-status h2");
// The server already sends the text, so seeing it does not mean the page works.
// Bars need the chart's width, so they appear only once the page has hydrated.
const hydrated = (page: Page) =>
  page.locator(".overview-bar").first().waitFor();

try {
  const failure = await startup;
  if (failure instanceof Error) throw failure;

  // Operator access is enforced on the server.
  const denied = await fetch(`${origin}/api/operator/overview`, {
    headers: cookies(userId),
  });
  assert.equal(denied.status, 403);
  passed("non-operator is refused", `HTTP ${denied.status}`);

  // The API contract agents and the page share.
  const response = await fetch(`${origin}/api/operator/overview?window=1h`, {
    headers: cookies(adminId),
  });
  assert.equal(response.status, 200);
  const overview = await response.json();
  assert.equal(overview.window, "1h");
  assert.equal(overview.bucketSeconds, 60);
  assert.equal(overview.traffic.data.length, 60);
  assert.equal(
    Date.parse(overview.generatedAt) - Date.parse(overview.start),
    Date.parse(overview.comparison.end) - Date.parse(overview.comparison.start),
  );
  assert.equal(overview.comparison.traffic.data.length, 60);
  assert.equal(overview.failures.data.length, 60);
  assert.equal(overview.status.level, "ok", JSON.stringify(overview.status));
  assert.equal(overview.status.headline, HEALTHY);
  // Most reports of the full check only say it is waiting for a deployment.
  // The time shown is when it last checked anything.
  const { full } = overview.synthetics.data.latest;
  // A real check starts every 6 hours. Until the next report it is the latest
  // result itself, and its time is when it reported, 41 seconds after its start.
  assert(
    Date.parse(full.checkedAt) % (6 * 3600000) < 60000,
    `Not the last real check: ${JSON.stringify(full)}`,
  );
  const succeeded = Date.parse(overview.work.data.runs.lastSucceededAt);
  assert(
    Math.abs(Date.now() - succeeded - 10 * 60000) < 5 * 60000,
    `Wrong last success: ${overview.work.data.runs.lastSucceededAt}`,
  );
  assert.equal(overview.synthetics.data.latest.quick.passed, true);
  assert.equal(overview.databaseUsage.data.passed, true);
  assert.equal(overview.databaseUsage.data.hoursPerDay, 0.8);
  assert(
    overview.problems.data.some((item: { text: string }) =>
      item.text.includes("/mcp status=401"),
    ),
  );
  assert.equal(
    overview.work.data.runs.buckets.reduce(
      (sum: number, item: { started: number }) => sum + item.started,
      0,
    ),
    14,
  );
  assert.equal(overview.work.data.runs.active, 1);
  assert.equal(overview.work.data.runs.waiting, 2);
  const again = await (
    await fetch(`${origin}/api/operator/overview?window=1h`, {
      headers: cookies(adminId),
    })
  ).json();
  assert.equal(again.generatedAt, overview.generatedAt);
  passed(
    "overview API",
    `60 one-minute buckets, healthy status, 14 runs, cached response reused (${overview.generatedAt})`,
  );
  const invalid = await fetch(`${origin}/api/operator/overview?window=2h`, {
    headers: cookies(adminId),
  });
  assert.equal(invalid.status, 400);
  passed("invalid window is rejected", `HTTP ${invalid.status}`);

  // Desktop, dark: the default operator view.
  const desktop: BrowserContext = await context(adminId);
  const page = await desktop.newPage();
  watch(page);
  for (const account of [adminId, userId]) {
    const session = account === adminId ? desktop : await context(account);
    const dashboard = account === adminId ? page : await session.newPage();
    await dashboard.goto(origin);
    await dashboard
      .getByRole("button", { name: "Personal", exact: true })
      .click();
    const settings = dashboard.getByRole("menuitem", {
      name: "Workspace settings",
    });
    await settings.waitFor();
    const admin = dashboard.getByRole("menuitem", {
      name: "Admin",
      exact: true,
    });
    if (account === adminId) {
      assert.equal(await admin.count(), 1);
      assert.equal(
        await settings.evaluate((node) => node.nextElementSibling?.textContent),
        "Admin",
      );
      await admin.press("Enter");
      await dashboard.waitForURL(`${origin}/admin`);
    } else {
      assert.equal(await admin.count(), 0);
      await session.close();
    }
  }
  await headline(page).filter({ hasText: HEALTHY }).waitFor();
  const facts = (await page.locator(".overview-status").textContent())!;
  assert.match(
    facts,
    /API, MCP and sign-in checked (just now|\d+[smhd] ago)\./,
  );
  assert.match(facts, /Last successful run ended 1\dm ago\./);
  assert.equal(
    await page
      .getByRole("navigation", { name: "Admin tools" })
      .getByRole("link", { name: "Overview" })
      .getAttribute("aria-current"),
    "page",
  );
  // The entire timeline must render before any interaction.
  for (const chart of [
    ".overview-requests .overview-bar",
    ".overview-line.overview-p95 line",
    ".overview-bar.overview-runs",
    ".overview-cell",
  ]) {
    await page.locator(chart).first().waitFor({ state: "visible" });
  }
  const bars = page.locator(".overview-requests .overview-bar");
  // The chart draws once it has measured its width, after the headline shows.
  await bars.first().waitFor();
  assert((await bars.count()) > 40, "Request bars did not render.");
  await page.waitForTimeout(800);
  await shot(page, "desktop-dark", true);
  passed("desktop dark first paint", `${await bars.count()} request bars`);

  // The axis moves with time between refreshes.
  const drift = page.locator(".overview-requests svg g[clip-path] > g");
  const first = await drift.getAttribute("transform");
  await page.waitForTimeout(2500);
  const second = await drift.getAttribute("transform");
  assert.notEqual(first, second, "The time axis did not move.");
  passed("time axis streams", `${first} -> ${second}`);

  // Let one live refresh land, then keep that sample for the comparisons.
  const polling = "**/api/operator/overview?window=1h";
  let sample: string | undefined;
  await page.route(polling, async (route) => {
    sample ??= await (await route.fetch()).text();
    await route.fulfill({ contentType: "application/json", body: sample });
  });
  const loaded = await page
    .locator("main.overview")
    .getAttribute("data-generated-at");
  await page.waitForFunction(
    (previous) =>
      document
        .querySelector("main.overview")
        ?.getAttribute("data-generated-at") !== previous,
    loaded,
    { timeout: 40000 },
  );
  const refreshed = await page
    .locator("main.overview")
    .getAttribute("data-generated-at");
  passed("live refresh", `${loaded} -> ${refreshed}`);

  // One crosshair runs down every track at the same x. One readout.
  const chart = page.locator(".overview-requests .overview-chart");
  const box = (await chart.boundingBox())!;
  // The age of the last check goes up each second. It is not a total.
  const vitals = async () =>
    (await page.locator(".overview-vitals").textContent())!.replace(
      /\d+[a-z]+ ago/,
      "",
    );
  const totals = await vitals();
  await page.mouse.move(box.x + box.width * 0.62, box.y + box.height * 0.5);
  const tooltip = page.locator(".overview-timeline .admin-interactive");
  await tooltip.waitFor();
  const bands = await page
    .locator(".overview-hover")
    .evaluateAll((nodes) =>
      nodes.map((node) => Math.round(node.getBoundingClientRect().x)),
    );
  assert.equal(bands.length, 4);
  assert(
    Math.max(...bands) - Math.min(...bands) <= 1,
    `Crosshair positions differ: ${bands.join(", ")}`,
  );
  // Headlines and the timeline inspect the same minute.
  assert.notEqual(await vitals(), totals);
  assert.equal(await page.locator(".admin-crosshair").count(), 8);
  assert.match(
    await tooltip.innerText(),
    /UTC.*requests.*Automated.*p50.*p95.*p99/s,
  );
  // Other buckets fade so the hovered one stands out.
  await page.waitForFunction(
    () =>
      Number(
        getComputedStyle(
          document.querySelector(
            ".overview-requests g[data-dim] > .overview-bar",
          )!,
        ).opacity,
      ) < 0.5,
  );
  // The readout covers every track at that minute.
  const readout = (await tooltip.textContent())!;
  for (const name of ["People", "p95", "Runs started", "Website + services"])
    assert(readout.includes(name), `Readout lacks ${name}: ${readout}`);
  const file = resolve(artifacts, "desktop-dark-hover.png");
  await page.screenshot({ path: file });
  receipt.screenshots.push(file);
  passed(
    "shared crosshair",
    "4 tracks and headline values follow the same minute",
  );
  await page.mouse.move(0, 0);

  await tooltip.waitFor({ state: "hidden" });
  await page.waitForFunction(
    () => !document.querySelector(".overview-vitals [data-face]"),
  );
  assert.equal(await vitals(), totals);
  // Keyboard reaches the same crosshair.
  await chart.focus();
  await page.keyboard.press("End");
  await page.locator(".overview-hover").nth(3).waitFor();
  await page.keyboard.press("Enter");
  await page.mouse.move(0, 0);
  await page.getByRole("button", { name: "Clear selection" }).waitFor();
  await page.keyboard.press("Tab");
  assert.equal(await page.locator(".admin-interactive a:focus").count(), 1);
  const bounds = new URL(
    await page
      .locator(".admin-interactive a")
      .evaluate((node: HTMLAnchorElement) => node.href),
  );
  assert.equal(
    bounds.searchParams.get("end"),
    await page.locator("main.overview").getAttribute("data-generated-at"),
  );
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".overview-hover"));
  passed(
    "keyboard crosshair",
    "End selects the newest bucket; Escape clears it",
  );

  // Inspect the right edge from a lower track without reframing the bars.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(
    () =>
      document
        .querySelector(".overview-requests svg g[clip-path] > g")
        ?.getAttribute("transform") === "translate(0 0)",
  );
  const lower = page.locator(".overview-chart").last();
  await lower.evaluate((node) => node.scrollIntoView({ block: "center" }));
  const geometry = () =>
    page.evaluate(() => {
      const box = (selector: string) => {
        const { x, y, width, height } = document
          .querySelector(selector)!
          .getBoundingClientRect();
        return { x, y, width, height };
      };
      return {
        scrollX,
        scrollY,
        scale: visualViewport?.scale,
        width: document.documentElement.scrollWidth,
        chart: box(".overview-requests .overview-chart"),
        bar: box(".overview-requests .overview-bar"),
      };
    });
  const resting = await geometry();
  const rect = (await lower.boundingBox())!;
  await page.mouse.move(rect.x + rect.width - 2, rect.y + rect.height / 2);
  await tooltip.waitFor();
  assert.deepEqual(await geometry(), resting);
  await page.mouse.move(0, 0);
  await tooltip.waitFor({ state: "hidden" });
  await lower.focus();
  await page.keyboard.press("End");
  await tooltip.waitFor();
  assert.deepEqual(await geometry(), resting);
  await page.keyboard.press("Escape");
  await tooltip.waitFor({ state: "hidden" });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.unroute(polling);

  // A check is one tier in one exact UTC bucket. Empty full checks are
  // common between deployments, even when the site is healthy.
  const site = page.getByRole("slider", {
    name: "Website checks",
    exact: true,
  });
  const fullLane = page.getByRole("slider", {
    name: "Website + services checks",
    exact: true,
  });
  const checkTip = page.locator(".overview-check-tip");
  await site.locator("i").first().hover();
  await checkTip.waitFor();
  assert.match(
    await checkTip.innerText(),
    /Website · Passed.*UTC.*1 passed · 0 failed/s,
  );
  assert.equal(await page.locator(".overview-hover").count(), 4);
  assert.equal(await page.locator(".overview-cell[data-selected]").count(), 2);
  await page.mouse.move(0, 0);
  await checkTip.waitFor({ state: "hidden" });
  await page.locator(".overview-queue .admin-trigger").last().focus();
  await page.keyboard.press("Tab");
  await checkTip.waitFor();
  await page.keyboard.press("Home");
  assert.equal(await site.getAttribute("aria-valuenow"), "1");
  await page.keyboard.press("ArrowRight");
  assert.equal(await site.getAttribute("aria-valuenow"), "2");
  assert.match((await site.getAttribute("aria-valuetext"))!, /UTC/);
  await page.keyboard.press("Escape");
  await checkTip.waitFor({ state: "hidden" });
  await fullLane.locator("[data-empty]").first().hover();
  assert.match(await checkTip.innerText(), /No checks/);
  assert.doesNotMatch(await checkTip.innerText(), /passed|failed/i);
  await page.mouse.move(0, 0);
  passed(
    "check inspection",
    "hover, keyboard, missing data and linked chart selection",
  );

  // Automated traffic is off by default and can be shown.
  const automated = page.getByRole("button", { name: /Automated/ });
  assert.equal(await automated.getAttribute("aria-pressed"), "false");
  await automated.click();
  assert(
    (await page.locator(".overview-requests .overview-automated").count()) > 40,
  );
  await automated.click();
  passed("automated traffic toggle", "hidden by default, shown on request");

  // The header has no pause control. A notice shows only when refreshes stop.
  const quiet = await desktop.newPage();
  watch(quiet);
  await quiet.clock.install();
  await quiet.goto(`${origin}/admin`);
  await headline(quiet).filter({ hasText: HEALTHY }).waitFor();
  // Idle time counts from hydration, so the clock must not jump before it.
  await hydrated(quiet);
  // A refresh can add intervals while the plot is frozen. End must reveal
  // the newest highlight even when it was beyond the old right edge.
  const track = quiet.locator(".overview-chart").last();
  await track.focus();
  await quiet.keyboard.press("End");
  await quiet.locator(".admin-interactive").waitFor();
  const later = (iso: string) =>
    new Date(Date.parse(iso) + 120000).toISOString();
  const next = {
    ...overview,
    start: later(overview.start),
    end: later(overview.end),
    generatedAt: later(overview.generatedAt),
  };
  await quiet.route(
    "**/api/operator/overview?*",
    (route) => route.fulfill({ json: next }),
    { times: 1 },
  );
  await quiet.clock.fastForward("00:20");
  await quiet
    .locator(`main[data-generated-at="${next.generatedAt}"]`)
    .waitFor();
  await quiet.keyboard.press("End");
  await track.locator(".overview-hover").waitFor();
  const lastInterval = (await track.locator(".overview-hover").boundingBox())!;
  const plot = (await track.boundingBox())!;
  assert(
    lastInterval.x < plot.x + plot.width,
    "End selected a hidden interval",
  );
  await quiet.keyboard.press("Escape");
  const heading = quiet.locator(".admin-heading");
  const notice = heading.getByRole("status");
  assert.equal(await heading.getByText("Live", { exact: true }).count(), 0);
  assert.equal(
    await heading.getByRole("button", { name: /pause|resume/i }).count(),
    0,
  );
  assert.equal(await notice.count(), 0);
  const refreshes: string[] = [];
  quiet.on("request", (request) => {
    if (request.url().includes("/api/operator/overview"))
      refreshes.push(request.url());
  });
  await quiet.clock.fastForward("31:00");
  await notice
    .filter({ hasText: "Paused after 30 minutes without activity" })
    .waitFor();
  const whileIdle = refreshes.length;
  await quiet.clock.fastForward("05:00");
  assert.equal(refreshes.length, whileIdle, "An idle page kept refreshing.");
  await Promise.all([
    quiet.waitForResponse(/\/api\/operator\/overview/),
    quiet.mouse.move(200, 200, { steps: 5 }),
  ]);
  await notice.waitFor({ state: "detached" });
  assert.equal(refreshes.length, whileIdle + 1, "Activity refreshed twice.");
  passed("idle notice", "refreshes stop, and one resumes on activity");

  // A failed or limited refresh says so, retries, and clears when one works.
  for (const status of [500, 429]) {
    await quiet.route("**/api/operator/overview?*", (route) =>
      route.fulfill({ status, json: { error: "Synthetic refresh failure." } }),
    );
    await quiet.clock.fastForward("02:00");
    await notice.filter({ hasText: /^Refresh failed · Updated / }).waitFor();
    await quiet
      .getByRole("alert")
      .filter({ hasText: "Synthetic refresh failure." })
      .waitFor();
    if (status === 500)
      for (const width of [320, 390, 1440]) {
        await quiet.setViewportSize({ width, height: 900 });
        await quiet.waitForTimeout(800);
        const over = await quiet.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        );
        assert(over <= 0, `The notice overflows by ${over}px at ${width}px.`);
        await shot(quiet, `refresh-failed-${width}`);
      }
    await quiet.unroute("**/api/operator/overview?*");
    await quiet.clock.fastForward("02:00");
    await notice.waitFor({ state: "detached" });
  }
  await quiet.close();
  passed("refresh failure notice", "shown for 500 and 429, then cleared");

  // Another window keeps the address and re-buckets every chart.
  await page.getByRole("button", { name: "15m", exact: true }).click();
  await page.waitForURL(/window=15m/);
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".overview-timeline .overview-tick").length >=
        4 && !document.querySelector(".overview-grid-layout[data-stale]"),
  );
  passed("15 minute window", "URL updated and charts re-bucketed");

  // A problem row opens the matching log search.
  await page.locator(".overview-problems li a").first().click();
  await page.waitForURL(/\/admin\/logs\?text=/);
  await page
    .getByRole("status")
    .filter({ hasText: /events?$/ })
    .waitFor();
  passed("problem opens logs", page.url().replace(origin, ""));

  // The logs page shows the latest logs when it opens, with one search. Each
  // search counts against a daily limit that all admins share.
  const searches: Record<string, unknown>[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/operator/logs/search"))
      searches.push(request.postDataJSON());
  });
  await page.goto(`${origin}/admin/logs`);
  await page
    .locator(".admin-event")
    .filter({ hasText: "Log event (fixture 1)" })
    .waitFor({ timeout: 15000 });
  for (const [name, width, height, colorScheme] of [
    ["logs-phone-dark", 390, 844, "dark"],
    ["logs-phone-light", 390, 844, "light"],
    ["logs-desktop-light", 1440, 1000, "light"],
    ["logs-desktop-dark", 1440, 1000, "dark"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme });
    await page.waitForTimeout(800);
    await shot(page, name);
  }
  assert.equal(searches.length, 1, JSON.stringify(searches));
  const { start: from, end: to, ...rest } = searches[0]!;
  assert.deepEqual(rest, { limit: 100 });
  assert.equal(Date.parse(String(to)) - Date.parse(String(from)), 15 * 60000);
  passed("logs load on open", "one search for the last 15 minutes");

  // A failure shows up live, without reloading.
  await page.goto(`${origin}/admin?window=15m`);
  await headline(page).filter({ hasText: HEALTHY }).waitFor();
  await scenario("failing");
  await page
    .waitForFunction(
      () =>
        /Synthetic check failing: health|server error/.test(
          document.querySelector(".overview-status h2")?.textContent || "",
        ),
      undefined,
      { timeout: 45000 },
    )
    .catch(async (error) => {
      console.error(
        "last refresh:",
        await page.locator("main.overview").getAttribute("data-generated-at"),
      );
      console.error("headline:", await headline(page).textContent());
      throw error;
    });
  assert.equal(
    await page.locator(".overview-status").getAttribute("data-level"),
    "problem",
  );
  assert((await page.locator(".overview-failures li").count()) > 0);
  await page.waitForTimeout(900);
  await site.locator("[data-failed]").last().hover();
  await checkTip.waitFor();
  assert.match(
    await checkTip.innerText(),
    /Website · Failed.*GET .api.health returned 500/s,
  );
  await fullLane.locator("[data-empty]").last().hover();
  assert.doesNotMatch(await checkTip.innerText(), /returned 500/);
  await shot(page, "desktop-dark-failing", true);
  passed("failure appears live", (await headline(page).textContent())!);
  await desktop.unrouteAll({ behavior: "ignoreErrors" });
  await desktop.close();

  // The check that signs in stopped, and only the every-minute one reports.
  // Nothing failed, but the page must not say that sign-in works.
  await scenario("silent");
  await reconciled();
  const silent = await (
    await fetch(`${origin}/api/operator/overview?window=7d`, {
      headers: cookies(adminId),
    })
  ).json();
  assert.equal(silent.status.level, "warning", JSON.stringify(silent.status));
  assert.equal(
    silent.status.headline,
    "The API, MCP and sign-in check stopped reporting.",
  );
  passed("silent check is not healthy", silent.status.headline);

  // Light scheme and a phone, both healthy.
  await scenario("healthy");
  await reconciled();
  const light = await context(adminId, { colorScheme: "light" });
  const lightPage = await light.newPage();
  watch(lightPage);
  await lightPage.goto(`${origin}/admin?window=6h`);
  await headline(lightPage)
    .filter({ hasText: HEALTHY })
    .waitFor({ timeout: 70000 })
    .catch(async (error) => {
      console.error(
        "recovery headline:",
        await headline(lightPage).textContent(),
      );
      console.error(
        "recovery last refresh:",
        await lightPage
          .locator("main.overview")
          .getAttribute("data-generated-at"),
      );
      throw error;
    });
  await lightPage.waitForTimeout(800);
  await shot(lightPage, "desktop-light");
  passed("desktop light", "6 hour window");
  await light.unrouteAll({ behavior: "ignoreErrors" });
  await light.close();

  const phone = await context(adminId, {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
  });
  const phonePage = await phone.newPage();
  watch(phonePage);
  await phonePage.goto(`${origin}/admin`);
  await headline(phonePage)
    .filter({ hasText: HEALTHY })
    .waitFor({ timeout: 30000 });
  await hydrated(phonePage);
  const overflow = await phonePage.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  assert(overflow <= 0, `The phone layout overflows by ${overflow}px.`);
  await phonePage.waitForTimeout(800);
  await shot(phonePage, "phone-dark", true);
  passed("phone layout", "no horizontal overflow");
  const phoneTip = phonePage.locator(".overview-check-tip");
  const strip = phonePage.getByRole("slider", {
    name: "Website checks",
    exact: true,
  });
  for (const cell of [strip.locator("i").first(), strip.locator("i").last()]) {
    await cell.tap();
    const bounds = (await phoneTip.boundingBox())!;
    assert(
      bounds.x >= 0 &&
        bounds.x + bounds.width <= 390 &&
        bounds.y >= 0 &&
        bounds.y + bounds.height <= 844,
    );
    assert.equal(await phonePage.locator(".overview-hover").count(), 4);
    assert.equal(
      await phonePage.locator(".admin-value [data-face]").count(),
      0,
    );
    await phonePage.locator("h1").tap();
    await phoneTip.waitFor({ state: "hidden" });
  }
  passed("phone checks", "both edges, reduced motion and outside dismissal");

  // Runs Lux could not finish change the headline, even though nothing else
  // is wrong. The longest reason must still fit a phone.
  for (const minutes of [5, 9])
    await pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
      [
        `clerk:${userId}`,
        randomUUID(),
        {
          state: "stopped",
          stopReason: "Browser startup exceeded three minutes",
          createdAt: new Date(Date.now() - minutes * 60000).toISOString(),
        },
      ],
    );
  await reconciled();
  await phonePage.goto(`${origin}/admin?window=24h`);
  await headline(phonePage)
    .filter({ hasText: "Lux could not finish 2 runs in this period." })
    .waitFor({ timeout: 30000 });
  const wide = await phonePage.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  assert(wide <= 0, `The longer headline overflows by ${wide}px.`);
  await phonePage.waitForTimeout(800);
  await shot(phonePage, "phone-dark-failed-runs");
  passed("failed runs headline", (await headline(phonePage).textContent())!);
  // CI times. The release step saves the line count; GitHub has the run times.
  const saved = Number(
    (await pool.query("SELECT count(*) FROM lux_ci_runs")).rows[0].count,
  );
  assert(saved >= 186, `Only ${saved} earlier release checks are saved.`);
  await saveSourceLines(pool, shipped, 250000);
  await saveSourceLines(pool, shipped, 250000);
  const refusedCi = await fetch(`${origin}/api/operator/ci`, {
    headers: cookies(userId),
  });
  assert.equal(refusedCi.status, 403);
  assert.equal(await readFile(`${githubState}.log`, "utf8"), "");
  const ciPage = await phone.newPage();
  watch(ciPage);
  await ciPage.goto(`${origin}/admin/ci`);
  await ciPage.locator("main[data-checked-at]").waitFor({ timeout: 30000 });
  const readCi = async (query = "") => {
    const result = await fetch(`${origin}/api/operator/ci${query}`, {
      headers: cookies(adminId),
    });
    assert.equal(result.status, 200);
    return result.json();
  };
  const ci = await readCi("?limit=500");
  assert.equal(ci.runs.length, saved + 2);
  assert.equal(ci.error, null);
  const {
    id: runId,
    seconds,
    jobSeconds,
    lines,
    minutesPerMillionLines,
  } = ci.runs.at(-2);
  assert.deepEqual(
    { runId, seconds, jobSeconds, lines, minutesPerMillionLines },
    {
      runId: 90000000001,
      seconds: 300,
      jobSeconds: 540,
      lines: 250000,
      minutesPerMillionLines: 20,
    },
  );
  // Nobody counted the lines of a version that was never released.
  assert.equal(ci.runs.at(-1).lines, null);
  assert.equal(ci.runs.at(-1).minutesPerMillionLines, null);
  assert.equal((await readCi("?limit=30")).runs.length, 30);
  const requests = (await readFile(`${githubState}.log`, "utf8"))
    .trim()
    .split("\n");
  assert.equal(requests.length, 3, requests.join(", "));
  passed(
    "CI times",
    `${saved} earlier runs and 2 new ones; 3 GitHub requests for 4 reads`,
  );

  // The page shows the same numbers, for each period.
  for (const [name, size] of [
    ["30 runs", 30],
    ["All runs", saved + 2],
    ["90 runs", 90],
  ] as const) {
    await ciPage.getByRole("button", { name, exact: true }).click();
    const expected = (await readCi(`?limit=${Math.min(size, 500)}`)).summary
      .minutesPerMillionLines;
    await ciPage
      .locator(".overview-vitals")
      .getByText(`${expected.last.toFixed(1)} min`, { exact: true })
      .waitFor();
    passed(
      `CI metrics for ${name}`,
      `${expected.last.toFixed(1)} min per million lines`,
    );
  }
  const ciChart = ciPage.locator(".overview-chart").first();
  await ciChart.focus();
  await ciPage.keyboard.press("End");
  const latestRun = (await ciPage.locator(".overview-tooltip").textContent())!;
  assert(latestRun.includes("Not counted"), latestRun);
  await ciPage.keyboard.press("ArrowLeft");
  await ciPage
    .locator(".overview-tooltip")
    .filter({ hasText: "20.0 min" })
    .waitFor();
  await ciPage.keyboard.press("Escape");
  await ciChart.blur();
  passed("CI keyboard readout", "each run is reachable with the arrow keys");
  assert.equal(
    await ciPage.getByRole("link", { name: "aaaaaaaa" }).getAttribute("href"),
    "https://github.com/luxagent-dev/lux/actions/runs/90000000001",
  );
  for (const [name, width, height, colorScheme] of [
    ["ci-phone-dark", 390, 844, "dark"],
    ["ci-phone-light", 390, 844, "light"],
    ["ci-narrow", 320, 700, "dark"],
    ["ci-desktop-light", 1440, 1000, "light"],
    ["ci-desktop-dark", 1440, 1000, "dark"],
  ] as const) {
    await ciPage.setViewportSize({ width, height });
    await ciPage.emulateMedia({ colorScheme });
    await ciPage.waitForTimeout(800);
    const over = await ciPage.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    assert(over <= 0, `${name} overflows by ${over}px.`);
    await shot(ciPage, name, true);
  }
  passed("CI layouts", "no horizontal overflow from 320 to 1440px");
  const ciBox = (await ciChart.boundingBox())!;
  await ciPage.mouse.move(ciBox.x + ciBox.width * 0.4, ciBox.y + 60);
  await ciPage.locator(".overview-tooltip").waitFor();
  const hovered = resolve(artifacts, "ci-desktop-dark-hover.png");
  await ciPage.screenshot({ path: hovered });
  receipt.screenshots.push(hovered);

  // Another server asks while GitHub refuses. Saved runs still arrive.
  await githubAnswers("refused");
  Object.assign(process.env, {
    LUX_OPERATOR_USER_IDS: adminId,
    LUX_TEST_GITHUB_STATE: githubState,
  });
  await import("./github-runs-fixture.ts");
  const refused = await readCiRuns(
    new PostgresStore(`clerk:${adminId}`, pool),
    {},
  );
  assert.equal(
    refused.error,
    "GitHub did not answer, so newer runs may be missing.",
  );
  assert.equal(refused.runs.length, saved + 2);
  passed("GitHub refuses", `${refused.runs.length} saved runs and a message`);
  await phone.unrouteAll({ behavior: "ignoreErrors" });
  await phone.close();

  assert.deepEqual(errors, [], errors.join("\n"));
  passed("browser errors", "none");
  await writeFile(
    resolve(artifacts, "receipt.json"),
    JSON.stringify(
      { ...receipt, finishedAt: new Date().toISOString() },
      null,
      2,
    ),
  );
  console.log("Admin overview checks passed.");
} finally {
  await browser.close();
  child.kill("SIGTERM");
  await pool.end();
}
