// Release check for a self-hosted server. It starts the server image with
// compose.yaml and empty volumes, then acts as the owner: sign in, save a
// model key, test a fixture shop, and read the report. The owner invites a
// person to a company workspace; the person makes an account from the link,
// joins, and changes their password. The owner makes a reset link the person
// uses, then removes them. Last, it restarts the server with a new owner
// password and checks that the report and its evidence remain while the old
// browser session ends.
//
// The image runs unchanged. Only the model provider and the provider's sandbox
// are simulated, by this process: a fetch preload in the server sends OpenAI
// calls made with the test key here. The sandbox records evidence through the
// same server callback the real one uses.
//
// Failures this catches: the image or compose file does not start from
// nothing; settings are missing; migrations or evidence storage are not
// prepared; sign-in, rate limits or sign-out break; invitation links don't
// lead to account creation or the account can't join; password changes,
// reset links or removal leave old sessions signed in; removal leaves a
// person in the workspace or able to sign in; a person who isn't the owner
// reaches the admin area; the scheduler never advances runs; provider
// callbacks are refused; data or evidence is lost on restart; an owner
// password change leaves old sessions signed in.
//
// Needs the image (LUX_SERVER_IMAGE, built by `bun run test:self-hosted`) and
// Podman. Containers reach this machine at LUX_TEST_HOST_FROM_CONTAINER.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { chromium, type Page } from "playwright";
import { freePort } from "../scripts/local.ts";
import { settingsFile } from "../scripts/serve.ts";
import { remoteConnection } from "../src/remote.ts";

const run = promisify(execFile);
const image = process.env.LUX_SERVER_IMAGE || "localhost/lux-server:dev";
const hostFromContainer =
  process.env.LUX_TEST_HOST_FROM_CONTAINER || "host.containers.internal";
const output = resolve("test-results/self-hosted-release");
const providerKey = "sk-test-release";
const findingTitle = "Cart total ignores the second item";
const ownerEmail = "owner@release.test";
const memberEmail = "member@release.test";
const receipts: Record<string, unknown>[] = [];
const step = (name: string, detail: Record<string, unknown> = {}) => {
  receipts.push({ step: name, at: new Date().toISOString(), ...detail });
  console.log(`ok - ${name}`);
};

// The sandbox posts evidence to the server over plain HTTP on this machine.
process.env.LUX_TEST_TRANSPORT = "1";
await mkdir(output, { recursive: true });

// The fixture shop. Two items cost $12 and $8, and the cart says $12.
const target = createServer((request, response) => {
  if (request.url === "/cart") {
    response.setHeader("content-type", "text/html");
    return response.end(
      "<h1>Cart</h1><ul><li>Mug $12</li><li>Tea $8</li></ul><p>Total: $12</p>",
    );
  }
  response.statusCode = 404;
  response.end();
});
const targetPort = await listen(target, "127.0.0.1");

// The model provider. Starting a session runs the sandbox's work.
const sessions = new Map<string, Record<string, unknown>>();
const reports = new Map<string, unknown>();
const provider = createServer(async (request, response) => {
  const path = new URL(request.url || "/", "http://provider").pathname;
  const reply = (value: unknown, status = 200) => {
    response.statusCode = status;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(value));
  };
  if (request.headers.authorization !== `Bearer ${providerKey}`)
    return reply({ error: { message: "Unknown key" } }, 401);
  if (path.startsWith("/v1/models") && request.method === "GET")
    return reply({ id: "gpt-6.2-sol", object: "model", owned_by: "test" });
  if (path === "/v1/agents/sessions" && request.method === "POST") {
    const body = (await json(request)) as {
      metadata: Record<string, string>;
      environment: { env: Record<string, string> };
    };
    const session = {
      id: `sess_${randomUUID()}`,
      status: "running",
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      metadata: body.metadata,
      environment: { type: "openai_hosted", id: "env_release" },
      created_at: Math.floor(Date.now() / 1000),
    };
    sessions.set(session.id, session);
    void sandbox(session, body.environment.env).catch((error) =>
      console.error("The simulated sandbox failed.", error),
    );
    return reply(session);
  }
  if (path === "/v1/agents/sessions" && request.method === "GET")
    return reply({ data: [...sessions.values()], has_more: false });
  const id = path.split("/")[4] || "";
  const session = sessions.get(id);
  if (path.endsWith("/turns"))
    return reply({
      data:
        session?.status === "idle"
          ? [
              {
                id: "turn",
                status: "completed",
                created_at: 100,
                started_at: 101,
                completed_at: 102,
                usage: session.usage,
              },
            ]
          : [],
      has_more: false,
    });
  if (path.endsWith("/items"))
    return reply({
      data: reports.has(id)
        ? [
            {
              id: "answer",
              type: "message",
              role: "assistant",
              phase: "final_answer",
              turn_id: "turn",
              content: [
                { type: "output_text", text: JSON.stringify(reports.get(id)) },
              ],
            },
          ]
        : [],
      has_more: false,
    });
  if (/\/(artifacts|traces|files)$/.test(path))
    return reply({ data: [], has_more: false });
  if (path.startsWith("/v1/agents/sessions/") && session) {
    if (request.method === "DELETE") {
      sessions.delete(id);
      return reply({ id, deleted: true });
    }
    return reply(session);
  }
  reply({ error: { message: "Unknown simulated provider request" } }, 404);
});
const providerPort = await listen(provider, "0.0.0.0");

// What the provider's sandbox does: open the shop, save what it saw through
// the server's browser callback, then finish with a report.
async function sandbox(
  session: Record<string, unknown> & { id: string },
  env: Record<string, string>,
) {
  const rpc = remoteConnection(
    env.LUX_BROWSER_ORIGIN!,
    env.LUX_BROWSER_RUN_ID!,
    env.LUX_BROWSER_TOKEN!,
  );
  const page = await fetch(`http://127.0.0.1:${targetPort}/cart`);
  const body = await page.text();
  // The server attaches the session to the run after this call returns.
  let evidence: { id: string } | undefined;
  for (let attempt = 0; !evidence; attempt++) {
    try {
      evidence = await rpc<{ id: string }>("native-browser", "insert", [
        "evidence",
        {
          runId: env.LUX_BROWSER_RUN_ID,
          phase: "explore",
          kind: "http",
          contextId: randomUUID(),
          action: { action: "request", method: "GET", path: "/cart" },
          observation: {
            url: "https://example.com/cart",
            status: page.status,
            body,
          },
        },
      ]);
    } catch (error) {
      if (attempt > 30) throw error;
      await new Promise((done) => setTimeout(done, 1000));
    }
  }
  reports.set(session.id, {
    findings: [
      {
        title: findingTitle,
        severity: "high",
        surface: null,
        primaryEvidenceId: evidence.id,
        impact: "Customers are undercharged for every item after the first.",
        expected: "The total for a $12 mug and $8 tea is $20.",
        actual: "The cart shows Total: $12.",
        steps: "Add the mug and the tea to the cart, then open /cart.",
        suggestedFix: "Sum every line item when computing the cart total.",
        evidence: body,
      },
    ],
    blockers: [],
  });
  Object.assign(session, {
    status: "idle",
    usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
  });
}

// Server settings, as an operator would make them, plus the test's preload.
const appPort = await freePort();
const origin = `http://localhost:${appPort}`;
const project = `lux-release-${randomBytes(4).toString("hex")}`;
const envPath = resolve(output, ".env");
const overridePath = resolve(output, "compose.test.yaml");
const settings = (password: string) =>
  settingsFile()
    .replace(/^APP_ORIGIN=.*$/m, `APP_ORIGIN=${origin}`)
    .replace(/^LUX_OWNER_EMAIL=.*$/m, `LUX_OWNER_EMAIL=${ownerEmail}`)
    .replace(/^LUX_OWNER_PASSWORD=.*$/m, `LUX_OWNER_PASSWORD=${password}`) +
  `LUX_IMAGE=${image}\nLUX_PORT=${appPort}\n`;
const firstPassword = randomBytes(18).toString("base64url");
const secondPassword = randomBytes(18).toString("base64url");
let envFile = settings(firstPassword);
await writeFile(envPath, envFile, { mode: 0o600 });
const preload = `const f=globalThis.fetch,o=process.env.LUX_TEST_PROVIDER_ORIGIN;globalThis.fetch=(i,n)=>{const r=new Request(i,n),u=new URL(r.url);return u.origin==="https://api.openai.com"&&r.headers.get("authorization")==="Bearer ${providerKey}"?f(new Request(o+u.pathname+u.search,r)):f(i,n)}`;
await writeFile(
  overridePath,
  [
    "services:",
    "  lux:",
    "    environment:",
    `      NODE_OPTIONS: ${JSON.stringify(`--import=data:text/javascript,${encodeURIComponent(preload)}`)}`,
    `      LUX_TEST_PROVIDER_ORIGIN: http://${hostFromContainer}:${providerPort}`,
    "",
  ].join("\n"),
);
const compose = (...args: string[]) =>
  run(
    "podman",
    [
      "compose",
      "-f",
      resolve("compose.yaml"),
      "-f",
      overridePath,
      "--env-file",
      envPath,
      "-p",
      project,
      ...args,
    ],
    { maxBuffer: 16 * 1024 * 1024 },
  );

async function healthy() {
  const end = Date.now() + 180000;
  while (Date.now() < end) {
    try {
      if ((await fetch(`${origin}/api/health`)).ok) return;
    } catch {
      // Starting.
    }
    await new Promise((done) => setTimeout(done, 1000));
  }
  const logs = await compose("logs", "--tail", "80", "lux").catch(
    (error: { stdout?: string; stderr?: string }) => error,
  );
  throw new Error(
    `The server did not become healthy.\n${logs.stdout}${logs.stderr}`,
  );
}

const browser = await chromium.launch({ headless: true });
// Uncaught errors in any page fail the check at the end.
const pageErrors: string[] = [];
const watchErrors = (context: import("playwright").BrowserContext) =>
  context.on("weberror", (error) =>
    pageErrors.push(
      `${error.page()?.url()}: ${error.error().stack || error.error().message}`,
    ),
  );
try {
  await compose("up", "-d");
  await healthy();
  step("server started from empty volumes", { image, project });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
  });
  watchErrors(context);
  const page = await context.newPage();
  await page.goto(origin);
  await page.waitForURL(/\/sign-in(?:\?|$)/);
  await page.screenshot({ path: `${output}/sign-in-desktop.png` });
  const phone = await browser.newPage({
    viewport: { width: 390, height: 844 },
  });
  await phone.goto(`${origin}/sign-in`);
  await phone.getByLabel("Password").waitFor();
  await phone.screenshot({ path: `${output}/sign-in-phone.png` });
  await phone.goto(`${origin}/sign-up`);
  await phone
    .getByText("To make an account, open the invitation link you were sent.")
    .waitFor();
  await phone.close();
  step("signed-out visits open sign-in; sign-up needs an invitation");

  await signIn(page, ownerEmail, "wrong-password-for-release");
  await page
    .getByRole("alert")
    .filter({ hasText: "That email and password don't match." })
    .waitFor();
  await signIn(page, ownerEmail, firstPassword);
  await page.waitForURL(`${origin}/`);
  const api = await apiFor(page);
  step("owner signed in with email and password");

  const state = (await api("/state")).body;
  assert.equal(state.operator, true);
  assert.equal(state.identity, "local");

  assert.equal(
    (await api("/account/openai-key", "PUT", { apiKey: providerKey })).status,
    200,
  );
  step("model key saved and checked with the provider");

  const setup = await api("/setup", "POST", {
    project: { name: "Fixture shop", origin: "https://example.com" },
    agent: { task: "Check that the cart total adds every item." },
  });
  assert.equal(setup.status, 201, JSON.stringify(setup.body));
  const agentId = setup.body.agent.id;
  const preflight = await api(`/agents/${agentId}/preflight`, "POST", {});
  assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
  const started = await api(`/agents/${agentId}/runs`, "POST", {});
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const runId = started.body.id;
  let runState = "";
  const end = Date.now() + 240000;
  while (Date.now() < end && runState !== "completed") {
    runState = (await api(`/runs/${runId}`)).body.run?.state;
    if (["failed", "stopped", "blocked"].includes(runState))
      throw new Error(`The run ended as ${runState}.`);
    await new Promise((done) => setTimeout(done, 5000));
  }
  assert.equal(runState, "completed");
  step("test ran against the fixture and finished", { runId });

  const feed = (await api("/findings/search", "POST", { actionableOnly: true }))
    .body;
  assert.equal(feed.total, 1);
  assert.equal(feed.items[0].title, findingTitle);
  const evidenceId = feed.items[0].evidenceIds[0];
  await page.goto(origin);
  await page.getByText(findingTitle).first().waitFor();
  await page.screenshot({ path: `${output}/report-desktop.png` });
  step("report shows the finding", { evidenceId });

  await people(page, api);

  envFile = envFile.replace(
    `LUX_OWNER_PASSWORD=${firstPassword}`,
    `LUX_OWNER_PASSWORD=${secondPassword}`,
  );
  await writeFile(envPath, envFile, { mode: 0o600 });
  await compose("down");
  await compose("up", "-d");
  await healthy();
  await page.goto(origin);
  await page.waitForURL(/\/sign-in(?:\?|$)/);
  step("restart with a new password ended the old session");

  await signIn(page, ownerEmail, secondPassword);
  await page.waitForURL(`${origin}/`);
  await page.getByText(findingTitle).first().waitFor();
  const csrfAfter = await workspaceCsrf(page);
  const evidence = await page.evaluate(
    async ({ id, csrf }) =>
      (
        await fetch(`/api/evidence/${id}`, { headers: { "x-lux-csrf": csrf } })
      ).json(),
    { id: evidenceId, csrf: csrfAfter },
  );
  assert.match(evidence.observation.body, /Total: \$12/);
  step("report and stored evidence survived the restart");

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.waitForURL(/\/sign-in$/);
  step("owner signed out");
  assert.deepEqual(pageErrors, [], "Pages had uncaught errors.");
} catch (error) {
  if (pageErrors.length) console.error("Page errors:", pageErrors);
  await serverLogs();
  throw error;
} finally {
  await browser.close();
  await compose("down", "-v").catch((error) =>
    console.error("Could not remove the test containers.", error),
  );
  target.close();
  provider.close();
  await writeFile(
    `${output}/result.json`,
    `${JSON.stringify({ image, steps: receipts }, null, 2)}\n`,
  );
  // The settings file holds secrets for containers that no longer exist.
  await writeFile(envPath, "");
}
console.log("Self-hosted release check passed.");

async function signIn(page: Page, email: string, password: string) {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

type Api = (
  path: string,
  method?: string,
  body?: unknown,
  workspace?: string,
) => Promise<{ status: number; body: any }>;

// API requests as the browser's signed-in person, with the CSRF token the
// workspace page sends.
async function apiFor(page: Page): Promise<Api> {
  // Each workspace has its own CSRF token.
  const tokens = new Map<string, string>();
  return async (path, method = "GET", body, workspace) => {
    const key = workspace || "";
    if (!tokens.has(key)) tokens.set(key, await workspaceCsrf(page, workspace));
    return page.evaluate(
      async ({ path, method, body, csrf, workspace }) => {
        const response = await fetch(`/api${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            "x-lux-csrf": csrf,
            ...(workspace ? { "x-lux-workspace": workspace } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
      },
      { path, method, body, csrf: tokens.get(key)!, workspace },
    );
  };
}

async function workspaceCsrf(page: Page, workspace?: string) {
  return page.evaluate(async (workspace) => {
    const response = await fetch("/api/state", {
      headers: workspace ? { "x-lux-workspace": workspace } : {},
    });
    return ((await response.json()) as { csrf: string }).csrf;
  }, workspace);
}

// The owner invites a person, who makes an account and joins. The person
// changes their password; the owner makes a reset link, then removes them.
async function people(owner: Page, ownerApi: Api) {
  const created = await ownerApi("/workspaces", "POST", {
    name: "Release team",
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const workspace = created.body.owner as string;
  const invited = await ownerApi(
    "/workspace/invitations",
    "POST",
    { email: memberEmail, role: "operator" },
    workspace,
  );
  assert.equal(invited.status, 201, JSON.stringify(invited.body));
  step("owner made a company workspace and invited a person");

  const member = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  watchErrors(member);
  const memberPage = await member.newPage();
  await memberPage.goto(invited.body.inviteUrl);
  await memberPage.waitForURL(/\/sign-up\?/);
  await memberPage.getByText("To join Release team").waitFor();
  assert.equal(await memberPage.getByLabel("Email").inputValue(), memberEmail);
  await memberPage.screenshot({ path: `${output}/create-account-phone.png` });
  const desktop = await browser.newPage({
    viewport: { width: 1440, height: 960 },
  });
  await desktop.goto(invited.body.inviteUrl);
  await desktop.getByText("To join Release team").waitFor();
  await desktop.screenshot({ path: `${output}/create-account-desktop.png` });
  await desktop.close();
  await memberPage.getByLabel("Password").fill("too-short");
  await memberPage.getByRole("button", { name: "Create account" }).click();
  await memberPage
    .getByRole("alert")
    .filter({ hasText: "Use at least 12 characters." })
    .waitFor();
  const firstMemberPassword = randomBytes(12).toString("base64url");
  await memberPage.getByLabel("Password").fill(firstMemberPassword);
  await memberPage.getByRole("button", { name: "Create account" }).click();
  await memberPage.getByRole("button", { name: "Join Release team" }).click();
  await memberPage.waitForURL((url) => !url.search.includes("workspaceInvite"));
  await memberPage.waitForLoadState("networkidle");
  const memberApi = await apiFor(memberPage);
  const joined = (await memberApi("/workspaces")).body.workspaces as {
    owner: string;
  }[];
  assert.ok(joined.some((item) => item.owner === workspace));
  assert.equal((await memberApi("/state")).body.operator, false);
  step("invited person made an account and joined the workspace");

  await memberPage.goto(`${origin}/admin`);
  await memberPage.getByText("Admin access required").waitFor();
  const signedOutAdmin = await browser.newPage();
  await signedOutAdmin.goto(`${origin}/admin/people`);
  await signedOutAdmin.waitForURL(/\/sign-in\?/);
  await signedOutAdmin.close();
  step("the admin area refuses everyone but the owner");

  const otherSession = await browser.newContext();
  const otherPage = await otherSession.newPage();
  await otherPage.goto(`${origin}/sign-in`);
  await signIn(otherPage, memberEmail, firstMemberPassword);
  await otherPage.waitForURL(`${origin}/`);
  const secondMemberPassword = randomBytes(12).toString("base64url");
  await memberPage.goto(`${origin}/account/password`);
  await memberPage.getByLabel("Current password").fill(firstMemberPassword);
  await memberPage.getByLabel("New password").fill(secondMemberPassword);
  await memberPage.getByRole("button", { name: "Change password" }).click();
  await memberPage.getByText("Password changed").waitFor();
  await memberPage.goto(origin);
  await memberPage.waitForURL(`${origin}/`);
  await otherPage.goto(origin);
  await otherPage.waitForURL(/\/sign-in(?:\?|$)/);
  await otherSession.close();
  step("a password change kept this session and ended the others");

  await owner.goto(`${origin}/admin/people`);
  const row = owner.getByRole("row").filter({ hasText: memberEmail });
  await row.getByRole("button", { name: "Create reset link" }).click();
  const resetLink = owner.getByLabel(`Reset link for ${memberEmail}`);
  await resetLink.waitFor();
  await owner.screenshot({ path: `${output}/people-desktop.png` });
  const resetUrl = await resetLink.inputValue();
  const ownerPhone = await owner.context().newPage();
  await ownerPhone.setViewportSize({ width: 390, height: 844 });
  await ownerPhone.goto(`${origin}/admin/people`);
  await ownerPhone.getByRole("cell", { name: memberEmail }).waitFor();
  await ownerPhone.screenshot({ path: `${output}/people-phone.png` });
  await ownerPhone.close();

  const resetContext = await browser.newContext();
  const resetPage = await resetContext.newPage();
  await resetPage.goto(resetUrl);
  const thirdMemberPassword = randomBytes(12).toString("base64url");
  await resetPage.getByLabel("New password").fill(thirdMemberPassword);
  await resetPage.getByRole("button", { name: "Save password" }).click();
  await resetPage.waitForURL(`${origin}/`);
  await memberPage.goto(origin);
  await memberPage.waitForURL(/\/sign-in(?:\?|$)/);
  await resetPage.goto(resetUrl);
  await resetPage
    .getByText("This reset link has expired or was already used.")
    .waitFor();
  step("a reset link set a new password once and ended old sessions");

  await row.getByRole("button", { name: "Remove" }).click();
  await owner
    .getByRole("alertdialog")
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await row.waitFor({ state: "detached" });
  await resetPage.goto(origin);
  await resetPage.waitForURL(/\/sign-in(?:\?|$)/);
  await signIn(resetPage, memberEmail, thirdMemberPassword);
  await resetPage
    .getByRole("alert")
    .filter({ hasText: "That email and password don't match." })
    .waitFor();
  const members = (await ownerApi("/workspace", "GET", undefined, workspace))
    .body.members as { email: string }[];
  assert.deepEqual(
    members.map((item) => item.email),
    [ownerEmail],
  );
  await resetContext.close();
  await member.close();
  step("removing the person signed them out and took them off the workspace");
}

async function serverLogs() {
  const logs = await compose("logs", "--tail", "120", "lux").catch(
    (error: { stdout?: string; stderr?: string }) => error,
  );
  console.error(`${logs.stdout || ""}${logs.stderr || ""}`);
}

function listen(server: ReturnType<typeof createServer>, host: string) {
  return new Promise<number>((done) =>
    server.listen(0, host, () => {
      const address = server.address();
      done(typeof address === "object" && address ? address.port : 0);
    }),
  );
}

async function json(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString() || "{}");
}
