import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { encode } from "next-auth/jwt";
import { chromium } from "playwright";

const url = process.env.LUX_TEST_DATABASE_URL;
assert(
  url && /^\/lux_test_[a-z0-9_]+$/.test(new URL(url).pathname),
  "Set LUX_TEST_DATABASE_URL to a disposable test database.",
);
const pool = new Pool({ connectionString: url });
await pool.query(
  await readFile(
    new URL("../migrations/001_hosted.sql", import.meta.url),
    "utf8",
  ),
);
const secret = randomBytes(32).toString("hex"),
  origin = "http://127.0.0.1:3197",
  owner = `github:test-${randomUUID()}`;
const child = spawn(
  process.execPath,
  ["node_modules/next/dist/bin/next", "start", "-p", "3197", "-H", "127.0.0.1"],
  {
    env: {
      ...process.env,
      DATABASE_URL: url,
      OPENAI_API_KEY: "local-test-not-real",
      FLY_APP: "lux-test",
      FLY_API_TOKEN: "local-test",
      FLY_IMAGE: "registry.fly.io/lux-test@sha256:" + "a".repeat(64),
      S3_BUCKET: "lux-test",
      AWS_REGION: "us-east-1",
      AUTH_SECRET: secret,
      AUTH_URL: origin,
      AUTH_TRUST_HOST: "true",
      APP_ORIGIN: origin,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      CRON_SECRET: randomBytes(32).toString("hex"),
    },
    stdio: "ignore",
  },
);
const browser = await chromium.launch({ headless: true });
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${origin}/api/state`)).status === 401) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert(ready, "Next server did not start.");
  const anonymous = await browser.newPage();
  await anonymous.goto(origin);
  await anonymous.getByRole("link", { name: "Sign in with GitHub" }).waitFor();
  assert.equal((await fetch(`${origin}/api/cron`)).status, 401);
  const context = await browser.newContext();
  // Exercise real Auth.js verification with a test-only signed session. This is
  // not a substitute for the external GitHub OAuth deployment acceptance check.
  const jwt = await encode({
    token: { sub: owner, name: "Test user" },
    secret,
    salt: "authjs.session-token",
    maxAge: 3600,
  });
  await context.addCookies([
    {
      name: "authjs.session-token",
      value: jwt,
      url: origin,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  const page = await context.newPage(),
    errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  let releaseSettings!: () => void, requestStarted!: () => void;
  const settings = new Promise<void>((resolve) => {
    releaseSettings = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    requestStarted = resolve;
  });
  await page.route("**/api/state", async (route) => {
    requestStarted();
    await settings;
    await route.continue();
  });
  await page.goto(origin);
  await requested;
  assert(await page.locator("#new-project").isDisabled());
  assert(await page.locator("#new-agent").isDisabled());
  releaseSettings();
  await page
    .getByRole("button", { name: "Add project", exact: true })
    .waitFor();
  await page.getByRole("button", { name: "Add project", exact: true }).click();
  await page.getByLabel("Project name").fill("Hosted project");
  await page.getByLabel("Application URL").fill("https://example.test");
  await page.getByLabel("API credential variable").fill("LUX_TARGET_API_TOKEN");
  assert.equal(
    await page.locator('input[name="allowLocal"]').isVisible(),
    false,
  );
  await page.locator("#save-editor").click();
  await page.locator("dialog").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Credentials", exact: true }).click();
  await page
    .getByLabel("Configured credential variable")
    .fill("LUX_TARGET_API_TOKEN");
  await page.getByLabel("Credential value").fill("private-browser-test-value");
  await page.locator("#save-editor").click();
  await page.locator("dialog").waitFor({ state: "hidden" });
  const state = await context.request.get(`${origin}/api/state`);
  assert.equal(state.status(), 200);
  assert(!(await state.text()).includes("private-browser-test-value"));
  await page.locator("#new-agent").click();
  await page.getByLabel("Agent name").fill("Hosted login");
  await page
    .getByLabel("Assignment")
    .fill("Invalid credentials must return 401.");
  await page
    .getByLabel("Scope", { exact: true })
    .fill("POST /api/login test session");
  await page.locator("#save-editor").click();
  await page.locator("dialog").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Start agent", exact: true }).click();
  await page
    .getByRole("heading", { name: "Hosted login", exact: true })
    .waitFor();
  await page.getByRole("button", { name: "Stop and clean up" }).click();
  await page.getByText("Stopping", { exact: true }).waitFor();
  const records = await pool.query(
    "SELECT data FROM lux_records WHERE owner=$1 AND kind='run'",
    [owner],
  );
  assert.equal(records.rows.length, 1);
  assert.equal(records.rows[0]!.data.state, "stopping");
  const other = await browser.newContext();
  const otherJWT = await encode({
    token: { sub: `github:other-${randomUUID()}` },
    secret,
    salt: "authjs.session-token",
    maxAge: 3600,
  });
  await other.addCookies([
    {
      name: "authjs.session-token",
      value: otherJWT,
      url: origin,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  assert.equal(
    (
      await other.request.get(`${origin}/api/runs/${records.rows[0]!.data.id}`)
    ).status(),
    404,
  );
  assert.equal(
    (
      await other.request.get(
        `${origin}/api/runs/${records.rows[0]!.data.id}/export`,
      )
    ).status(),
    404,
  );
  await mkdir("test-results", { recursive: true });
  await page.screenshot({
    path: "test-results/hosted-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await page.screenshot({
    path: "test-results/hosted-mobile.png",
    fullPage: true,
  });
  assert.deepEqual(errors, []);
  console.log(
    "Hosted browser checks passed: session verification, project, credential, agent, run, stop, account isolation, and layout.",
  );
} finally {
  await browser.close();
  child.kill("SIGTERM");
  await new Promise<void>((r) => child.once("exit", () => r()));
  await pool.end();
}
