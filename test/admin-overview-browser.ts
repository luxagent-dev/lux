// Real Next production server, Clerk verifier, PostgreSQL and Chromium.
// Axiom is the only stand-in (test/axiom-fixture.ts): no paid or external calls.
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
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";
import { chromium, type BrowserContext, type Page } from "playwright";
import { migrate } from "../scripts/migrate.ts";
import { freePort } from "../scripts/local.ts";

const clerk = clerkBuildFixture();
const url = process.env.LUX_TEST_DATABASE_URL;
assert(
  url && /^\/lux_test_[a-z0-9_]+$/.test(new URL(url).pathname),
  "Set LUX_TEST_DATABASE_URL to a disposable test database.",
);
const artifacts = resolve("test-results/admin-overview");
await mkdir(artifacts, { recursive: true });
const state = resolve(artifacts, "axiom-state.json");
const scenario = (mode: "healthy" | "failing") =>
  writeFile(state, JSON.stringify({ mode }));
await scenario("healthy");

const pool = new Pool({ connectionString: url });
await migrate(pool);
const adminId = `user_admin_${randomUUID()}`;
const userId = `user_${randomUUID()}`;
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
const port = await freePort();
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
      iat: now,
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
    "./test/axiom-fixture.ts",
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
      LUX_ENCRYPTION_KEY: encryptionKey,
      CRON_SECRET: randomBytes(32).toString("hex"),
    },
    stdio: ["ignore", "ignore", "inherit"],
  },
);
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
const headline = (page: Page) => page.locator(".overview-status h1");

try {
  let ready = false;
  for (let i = 0; i < 150 && !ready; i++) {
    try {
      ready =
        (
          await fetch(`${origin}/api/state`, {
            signal: AbortSignal.timeout(2000),
          })
        ).status === 401;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  assert(ready, "Next server did not start.");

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
  assert.equal(overview.status.level, "ok", JSON.stringify(overview.status));
  assert.equal(overview.status.headline, "Everything is working.");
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
  await page.goto(`${origin}/admin`);
  await page.waitForFunction(
    () =>
      document.querySelector(".overview-status h1")?.textContent ===
      "Everything is working.",
  );
  assert.equal(
    await page
      .getByRole("navigation", { name: "Admin tools" })
      .getByRole("link", { name: "Overview" })
      .getAttribute("aria-current"),
    "page",
  );
  const bars = page.locator(".overview-requests .overview-bar");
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

  // A refresh lands without reloading the page.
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
  await page.waitForFunction(
    (previous) =>
      document
        .querySelector("main.overview")
        ?.getAttribute("data-generated-at") !== previous,
    refreshed,
    { timeout: 40000 },
  );
  console.log(
    "ORDER live refresh between samples",
    totals === (await vitals()),
  );
  await page.mouse.move(box.x + box.width * 0.62, box.y + box.height * 0.5);
  const tooltip = page.locator(".overview-timeline .overview-tooltip");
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
  // The window totals stay put while the pointer explores.
  assert.equal(await vitals(), totals);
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
  for (const name of ["People", "p95", "Runs started", "Every minute"])
    assert(readout.includes(name), `Readout lacks ${name}: ${readout}`);
  const file = resolve(artifacts, "desktop-dark-hover.png");
  await page.screenshot({ path: file });
  receipt.screenshots.push(file);
  passed(
    "shared crosshair",
    "4 tracks highlight the same minute at the same x; totals stay put",
  );
  await page.mouse.move(0, 0);

  // Keyboard reaches the same crosshair.
  await chart.focus();
  await page.keyboard.press("End");
  await page.locator(".overview-hover").nth(3).waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".overview-hover"));
  passed(
    "keyboard crosshair",
    "End selects the newest bucket; Escape clears it",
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

  // Pause and resume live updates.
  await page.getByRole("button", { name: "Pause live updates" }).click();
  assert.equal(
    await page.locator(".overview-live").getAttribute("data-state"),
    "paused",
  );
  await page.getByRole("button", { name: "Resume live updates" }).click();
  await page.waitForFunction(
    () =>
      document.querySelector(".overview-live")?.getAttribute("data-state") ===
      "live",
  );
  passed("pause and resume", "paused, then live again");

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
  await page.locator(".overview-problems a").first().click();
  await page.waitForURL(/\/admin\/logs\?text=/);
  await page
    .getByRole("status")
    .filter({ hasText: /events?$/ })
    .waitFor();
  passed("problem opens logs", page.url().replace(origin, ""));

  // A failure shows up live, without reloading.
  await page.goto(`${origin}/admin?window=15m`);
  await headline(page).filter({ hasText: "Everything is working." }).waitFor();
  await scenario("failing");
  await page
    .waitForFunction(
      () =>
        /Synthetic check failing: health|server error/.test(
          document.querySelector(".overview-status h1")?.textContent || "",
        ),
      undefined,
      { timeout: 45000 },
    )
    .catch(async (error) => {
      console.error(
        "live:",
        await page.locator(".overview-live").textContent(),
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
  await shot(page, "desktop-dark-failing", true);
  passed("failure appears live", (await headline(page).textContent())!);
  await desktop.unrouteAll({ behavior: "ignoreErrors" });
  await desktop.close();

  // Light scheme and a phone, both healthy.
  await scenario("healthy");
  await reconciled();
  const light = await context(adminId, { colorScheme: "light" });
  const lightPage = await light.newPage();
  watch(lightPage);
  await lightPage.goto(`${origin}/admin?window=6h`);
  await headline(lightPage)
    .filter({ hasText: "Everything is working." })
    .waitFor({ timeout: 70000 })
    .catch(async (error) => {
      console.error(
        "recovery headline:",
        await headline(lightPage).textContent(),
      );
      console.error(
        "recovery live:",
        await lightPage.locator(".overview-live").textContent(),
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
  });
  const phonePage = await phone.newPage();
  watch(phonePage);
  await phonePage.goto(`${origin}/admin`);
  await headline(phonePage)
    .filter({ hasText: "Everything is working." })
    .waitFor({ timeout: 30000 });
  const overflow = await phonePage.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  assert(overflow <= 0, `The phone layout overflows by ${overflow}px.`);
  await phonePage.waitForTimeout(800);
  await shot(phonePage, "phone-dark", true);
  passed("phone layout", "no horizontal overflow");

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
