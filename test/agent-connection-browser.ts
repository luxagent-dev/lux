import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  randomBytes,
  randomUUID,
  generateKeyPairSync,
  sign,
} from "node:crypto";
import { readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { chromium } from "playwright";
import { checkPage } from "./ui-audit.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  auth as oauth,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

const clerkConfig = clerkBuildFixture();
const url = process.env.LUX_TEST_DATABASE_URL!;
assert(
  url && /^\/lux_test_[a-z0-9_]+$/.test(new URL(url).pathname),
  "Use a disposable test database.",
);
const pool = new Pool({ connectionString: url });
const schema = `oauth_browser_${randomUUID().replaceAll("-", "")}`;
await pool.query(`CREATE SCHEMA ${schema}`);
const isolated = new URL(url);
isolated.searchParams.set("options", `-c search_path=${schema}`);
const testDB = new Pool({ connectionString: isolated.toString() });
for (const file of (await readdir(new URL("../migrations/", import.meta.url)))
  .filter((name) => name.endsWith(".sql"))
  .sort())
  await testDB.query(
    await readFile(new URL(`../migrations/${file}`, import.meta.url), "utf8"),
  );
const origin = "http://localhost:3299";
const userId = "user_oauthbrowser";
const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
function sessionToken(sub: string) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test" }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      v: 2,
      sub,
      sid: `sess_${sub}`,
      iss: clerkConfig.issuer,
      azp: origin,
      iat: now,
      nbf: now - 5,
      exp: now + 600,
      sts: "active",
      fva: [0, -1],
    }),
  ).toString("base64url");
  return `${header}.${payload}.${sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url")}`;
}
// A local Clerk backend fixture. The app still uses Clerk's real session verifier.
let disabled = false;
const clerk = createServer((req, res) => {
  if (!req.url?.endsWith(`/users/${userId}`)) {
    res.writeHead(404, { "content-type": "application/json" }).end(
      JSON.stringify({
        errors: [{ code: "resource_not_found", message: "Not found" }],
      }),
    );
    return;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(
    JSON.stringify({
      id: userId,
      banned: disabled,
      locked: false,
      email_addresses: [],
      phone_numbers: [],
      web3_wallets: [],
      external_accounts: [],
      saml_accounts: [],
      enterprise_accounts: [],
      passkeys: [],
      public_metadata: {},
      private_metadata: {},
      unsafe_metadata: {},
    }),
  );
});
clerk.listen(0, "127.0.0.1");
await once(clerk, "listening");
const clerkPort = (clerk.address() as { port: number }).port;
let callback = new URL("http://127.0.0.1/callback");
const callbackServer = createServer((req, res) => {
  callback = new URL(
    req.url!,
    `http://127.0.0.1:${(callbackServer.address() as { port: number }).port}`,
  );
  res
    .writeHead(200, { "content-type": "text/html" })
    .end("<p>Connection result received.</p>");
});
callbackServer.listen(0, "127.0.0.1");
await once(callbackServer, "listening");
const callbackOrigin = `http://127.0.0.1:${(callbackServer.address() as { port: number }).port}`;
const callbackURL = `${callbackOrigin}/callback`;
const child = spawn(
  process.execPath,
  [
    "--import",
    "./test/openai-fixture.ts",
    "node_modules/next/dist/bin/next",
    "start",
    "-p",
    "3299",
    "-H",
    "localhost",
  ],
  {
    env: {
      ...process.env,
      APP_ORIGIN: origin,
      DATABASE_URL: isolated.toString(),
      LUX_CSRF_SECRET: randomBytes(32).toString("hex"),
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: clerkConfig.publishableKey,
      LUX_DEPLOYMENT_ID: clerkConfig.deploymentId,
      CLERK_SECRET_KEY: "sk_live_local_only",
      CLERK_API_URL: `http://127.0.0.1:${clerkPort}`,
      CLERK_JWT_KEY: publicKey
        .export({ type: "spki", format: "pem" })
        .toString(),
      FLY_APP: "test",
      FLY_API_TOKEN: "test",
      FLY_IMAGE: "registry.fly.io/test@sha256:" + "a".repeat(64),
      S3_BUCKET: "test",
      AWS_REGION: "us-east-1",
      CLERK_WEBHOOK_SIGNING_SECRET: "test",
      CRON_SECRET: "test",
    },
    stdio: ["ignore", "ignore", "pipe"],
  },
);
let errors = "";
child.stderr.on("data", (chunk) => {
  errors += chunk;
});
const browser = await chromium.launch(
  process.platform === "darwin"
    ? { channel: "chrome", headless: true }
    : { headless: true },
);
let release!: () => void;
const externalSDK = new Promise<void>((resolve) => {
  release = resolve;
});
const sdk = new Client({ name: "OAuth browser test", version: "1" });
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      if (
        (await fetch(`${origin}/.well-known/oauth-authorization-server`)).ok
      ) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert(ready, errors);
  const anonymous = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(anonymous.status, 401);
  assert.match(
    anonymous.headers.get("www-authenticate")!,
    /oauth-protected-resource\/mcp/,
  );
  assert.equal(
    (
      await fetch(`${origin}/mcp`, {
        method: "POST",
        headers: { origin: "https://evil.test" },
      })
    ).status,
    403,
  );
  let clientInfo: OAuthClientInformationMixed | undefined;
  let tokens: OAuthTokens | undefined;
  let verifier = "";
  let authorizationURL = new URL(origin);
  const provider: OAuthClientProvider = {
    redirectUrl: callbackURL,
    clientMetadata: {
      client_name: "My test agent",
      redirect_uris: [callbackURL],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
    state: () => "browser-test-state",
    clientInformation: () => clientInfo,
    saveClientInformation: (value) => {
      clientInfo = value;
    },
    tokens: () => tokens,
    saveTokens: (value) => {
      tokens = value;
    },
    redirectToAuthorization: (value) => {
      authorizationURL = value;
    },
    saveCodeVerifier: (value) => {
      verifier = value;
    },
    codeVerifier: () => verifier,
  };
  assert.equal(
    await oauth(provider, {
      serverUrl: new URL(`${origin}/mcp`),
      scope: "lux:read lux:write lux:run lux:credentials lux:cleanup",
    }),
    "REDIRECT",
  );
  const signedOut = await fetch(authorizationURL, { redirect: "manual" });
  assert(
    [302, 303, 307].includes(signedOut.status),
    `Anonymous authorization: ${signedOut.status}`,
  );
  assert.match(signedOut.headers.get("location")!, /sign-in/);
  const context = await browser.newContext({ deviceScaleFactor: 2 });
  await context.route(`${clerkConfig.issuer}/**`, async (route) => {
    await externalSDK;
    await route.abort();
  });
  const issuedAt = String(Math.floor(Date.now() / 1000));
  await context.addCookies([
    {
      name: "__session",
      value: sessionToken(userId),
      url: origin,
      httpOnly: true,
      sameSite: "Lax",
    },
    {
      name: "__client_uat",
      value: issuedAt,
      url: origin,
    },
  ]);
  const page = await context.newPage();
  await page.goto(authorizationURL.toString(), {
    waitUntil: "domcontentloaded",
  });
  await page
    .getByRole("heading", { name: "Connect My test agent to Lux" })
    .waitFor();
  assert(
    await page.getByText("Start and control runs", { exact: true }).isVisible(),
  );
  const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
  await mkdir("test-results/agent-connection", { recursive: true });
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      const report = await checkPage(page, policy);
      await writeFile(
        `test-results/agent-connection/consent-${width}-${colorScheme}.json`,
        JSON.stringify(report, null, 2),
      );
      await page.screenshot({
        path: `test-results/agent-connection/consent-${width}-${colorScheme}.png`,
        fullPage: true,
      });
      assert.deepEqual(
        report.findings,
        [],
        `Production consent ${width} ${colorScheme}`,
      );
    }
  }
  const form = await page
    .locator('form[action="/oauth/consent"]')
    .evaluate((element) =>
      Object.fromEntries(new FormData(element as HTMLFormElement)),
    );
  const csrfFailure = await context.request.post(`${origin}/oauth/consent`, {
    headers: { origin },
    form: { ...form, csrf: "wrong", decision: "allow" },
  });
  assert.equal(csrfFailure.status(), 403);
  const foreignOrigin = await context.request.post(`${origin}/oauth/consent`, {
    headers: { origin: "https://evil.test" },
    form: { ...form, decision: "allow" },
  });
  assert.equal(foreignOrigin.status(), 403);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page
    .waitForURL(`${callbackOrigin}/**`, { waitUntil: "domcontentloaded" })
    .catch(async (error) => {
      console.error(
        "Callback failed",
        page.url(),
        await page.locator("body").innerText(),
      );
      throw error;
    });
  assert.equal(callback.searchParams.get("error"), "access_denied");
  assert.equal(
    (await testDB.query("SELECT count(*)::int AS n FROM lux_agent_connections"))
      .rows[0].n,
    0,
  );
  await page.goto(authorizationURL.toString(), {
    waitUntil: "domcontentloaded",
  });
  await mkdir("test-results/agent-connection", { recursive: true });
  await page.screenshot({
    path: "test-results/agent-connection/consent.png",
    fullPage: true,
  });
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page
    .waitForURL(`${callbackOrigin}/**`, { waitUntil: "domcontentloaded" })
    .catch(async (error) => {
      console.error(
        "Callback failed",
        page.url(),
        await page.locator("body").innerText(),
      );
      throw error;
    });
  assert.equal(callback.searchParams.get("state"), "browser-test-state");
  assert(callback.searchParams.get("code"), `${callback}`);
  assert.equal(
    await oauth(provider, {
      serverUrl: new URL(`${origin}/mcp`),
      authorizationCode: callback.searchParams.get("code")!,
    }),
    "AUTHORIZED",
  );
  await sdk.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      authProvider: provider,
    }),
  );
  const tools = await sdk.listTools();
  assert(
    tools.tools.some((tool) => tool.name === "lux_post_agents_by_id_runs"),
  );
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await sdk.callTool({ name, arguments: args });
    const parsed = JSON.parse((result.content as { text: string }[])[0]!.text);
    return { isError: result.isError, ...parsed };
  }
  const key = randomUUID();
  const created = await call("lux_post_projects", {
    body: { origin: "https://target.example.test" },
    idempotencyKey: key,
  });
  assert.equal(created.status, 201, JSON.stringify(created));
  const projectId = created.result.id;
  assert.equal(
    (
      await call("lux_post_projects", {
        body: { origin: "https://target.example.test" },
        idempotencyKey: key,
      })
    ).result.id,
    projectId,
  );
  assert.equal(
    (
      await call("lux_put_projects_by_id_login_credentials", {
        id: projectId,
        body: {
          username: "target@example.test",
          password: "test-only-target-password",
        },
      })
    ).status,
    200,
  );
  const agent = await call("lux_post_agents", {
    body: {
      projectId,
      name: "Test target",
      task: "Test login with {{login:username}} and {{login:password}}.",
      maxMinutes: 1,
      maxActions: 5,
      intervalMinutes: 0,
    },
    idempotencyKey: randomUUID(),
  });
  assert.equal(agent.status, 201, JSON.stringify(agent));
  const startKey = randomUUID();
  const missingKey = await call("lux_post_agents_by_id_runs", {
    id: agent.result.id,
    body: {},
    idempotencyKey: startKey,
  });
  assert.equal(missingKey.isError, true);
  assert.equal(
    (
      await testDB.query(
        "SELECT count(*)::int AS n FROM lux_records WHERE kind='run'",
      )
    ).rows[0].n,
    0,
  );
  const savedKey = await call("lux_put_account_openai_key", {
    body: { apiKey: "sk-test-browser-openai" },
  });
  assert.equal(savedKey.status, 200, JSON.stringify(savedKey));
  const run = await call("lux_post_agents_by_id_runs", {
    id: agent.result.id,
    body: {},
    idempotencyKey: startKey,
  });
  assert.equal(run.status, 201, JSON.stringify(run));
  assert.equal(
    (
      await call("lux_post_agents_by_id_runs", {
        id: agent.result.id,
        body: {},
        idempotencyKey: startKey,
      })
    ).result.id,
    run.result.id,
  );
  assert.equal(
    (
      await testDB.query(
        "SELECT count(*)::int AS n FROM lux_records WHERE kind='run'",
      )
    ).rows[0].n,
    1,
  );
  assert.equal(
    (
      await call("lux_post_runs_by_id_control", {
        id: run.result.id,
        body: { command: "stop" },
        idempotencyKey: randomUUID(),
      })
    ).status,
    200,
  );
  const originalAccess = tokens!.access_token;
  await testDB.query(
    "UPDATE lux_agent_connections SET access_expires_at=now()-interval '1 second'",
  );
  const refreshed = await call("lux_get_account");
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed));
  assert.notEqual(tokens!.access_token, originalAccess);
  disabled = true;
  const disabledResponse = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens!.access_token}`,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  assert.equal(disabledResponse.status, 403);
  const disabledRefresh = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      client_id: clientInfo!.client_id,
      grant_type: "refresh_token",
      refresh_token: tokens!.refresh_token!,
      resource: `${origin}/mcp`,
    }),
  });
  assert.equal(disabledRefresh.status, 400);
  disabled = false;
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("menuitem", { name: "Agent access", exact: true })
    .click();
  await page
    .getByRole("heading", { name: "My test agent", exact: true })
    .waitFor();
  assert.equal(
    await page.getByLabel("Lux MCP address").inputValue(),
    `${origin}/mcp`,
  );
  await page.screenshot({
    path: "test-results/agent-connection/connections.png",
    fullPage: true,
  });
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await page.getByText("Disconnected", { exact: true }).waitFor();
  const revoked = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens!.access_token}`,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  assert.equal(revoked.status, 401);
  const refreshDenied = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      client_id: clientInfo!.client_id,
      grant_type: "refresh_token",
      refresh_token: tokens!.refresh_token!,
      resource: `${origin}/mcp`,
    }),
  });
  assert.equal(refreshDenied.status, 400);
  console.log(
    "OAuth browser flow passed: discovery, sign-in redirect, consent, cancel, CSRF, SDK tools, credentials, bounded run admission, retries, refresh, disabled account, and disconnect.",
  );
} finally {
  release();
  await sdk.close();
  await browser.close();
  child.kill("SIGTERM");
  await once(child, "exit");
  callbackServer.closeAllConnections();
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()));
  clerk.closeAllConnections();
  await new Promise<void>((resolve) => clerk.close(() => resolve()));
  await testDB.end();
  await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  await pool.end();
  if (errors.includes("Error:")) process.stderr.write(errors);
}
