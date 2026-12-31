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
import { openSettingsMenu } from "./settings-page.ts";
import assert from "node:assert/strict";
import { dashboardDocument } from "./dashboard-document.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { chromium, type Page, type BrowserContext } from "playwright";
import { remoteConnection } from "../src/remote.ts";
import {
  apiFor,
  image,
  json,
  joinWorkspace,
  listen,
  ownerEmail,
  pageErrors,
  providerKey,
  receipts,
  selfHostedServer,
  signIn,
  type Api,
  type ProviderHandler,
} from "./self-hosted-server.ts";

const output = resolve("test-results/self-hosted-release");
const findingTitle = "Cart total ignores the second item";
const memberEmail = "member@release.test";
const { step, save } = receipts(output);

// The sandbox posts evidence to the server over plain HTTP on this machine.
process.env.LUX_TEST_TRANSPORT = "1";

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
const provider: ProviderHandler = async (request, reply) => {
  const path = new URL(request.url || "/", "http://provider").pathname;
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
};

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

const server = await selfHostedServer(output, provider);
const { origin } = server;
// Without this, Chromium refuses a picture taken before a new page's first frame:
// https://github.com/microsoft/playwright/issues/44327
process.env.PLAYWRIGHT_LEGACY_SCREENSHOT = "1";
const browser = await chromium.launch({ headless: true });
// Uncaught errors in any page fail the check at the end.
const errors = pageErrors();
try {
  step("server started from empty volumes", { image, project: server.project });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
  });
  errors.watch(context);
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
  // "/" is the workspace here, so nothing on a public page leads to sections of
  // a homepage.
  await phone.goto(`${origin}/privacy`);
  await phone.getByRole("button", { name: "Open navigation" }).click();
  await phone
    .getByRole("dialog")
    .getByRole("link", { name: "Contact support" })
    .waitFor();
  assert.equal(await phone.locator('a[href^="/#"]').count(), 0);
  await phone.close();
  step(
    "signed-out visits open sign-in; sign-up needs an invitation; public pages have no homepage links",
  );

  await signIn(page, ownerEmail, "wrong-password-for-release");
  await page
    .getByRole("alert")
    .filter({ hasText: "That email and password don't match." })
    .waitFor();
  const signedIn = dashboardDocument(page);
  await signIn(page, ownerEmail, server.ownerPassword);
  await page.waitForURL(`${origin}/`);
  const api = apiFor(page);
  step("owner signed in with email and password");

  const state = (await api("/state")).body;
  await signedIn();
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
  // The scheduler runs the shop test on the server. Use that time to check
  // the company workspace before reading the personal report.
  await people(page, api);
  while (Date.now() < end && runState !== "completed") {
    runState = (await api(`/runs/${runId}`)).body.run?.state;
    if (["failed", "stopped", "blocked"].includes(runState))
      throw new Error(`The run ended as ${runState}.`);
    if (runState !== "completed")
      await new Promise((done) => setTimeout(done, 1000));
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

  const secondPassword = randomBytes(18).toString("base64url");
  await server.updateSettings({ LUX_OWNER_PASSWORD: secondPassword });
  await page.goto(origin);
  await page.waitForURL(/\/sign-in(?:\?|$)/);
  step("restart with a new password ended the old session");

  await signIn(page, ownerEmail, secondPassword);
  await page.waitForURL(`${origin}/`);
  await page.getByText(findingTitle).first().waitFor();
  const evidence = (await apiFor(page)(`/evidence/${evidenceId}`)).body;
  assert.match(evidence.observation.body, /Total: \$12/);
  step("report and stored evidence survived the restart");

  await openSettingsMenu(page);
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await page.waitForURL(/\/sign-in$/);
  step("owner signed out");
  errors.assertNone();
} catch (error) {
  if (errors.errors.length) console.error("Page errors:", errors.errors);
  console.error(await server.logs());
  throw error;
} finally {
  await browser.close();
  await server.stop();
  target.close();
  await save();
}
console.log("Self-hosted release check passed.");

/**
 * Lux sends someone whose session ended to sign-in. An open page may already be
 * on its way there, which would interrupt opening another address in it.
 */
async function sessionEnded(context: BrowserContext) {
  const page = await context.newPage();
  await page.goto(origin);
  await page.waitForURL(/\/sign-in(?:\?|$)/);
  await page.close();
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
  errors.watch(member);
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
  const registered = dashboardDocument(memberPage);
  await memberPage.getByLabel("Password").fill(firstMemberPassword);
  await memberPage.getByRole("button", { name: "Create account" }).click();
  await memberPage.getByRole("button", { name: "Join Release team" }).waitFor();
  await registered();
  await joinWorkspace(memberPage, "Release team");
  const memberApi = apiFor(memberPage);
  const joined = (await memberApi("/workspaces")).body.workspaces as {
    owner: string;
  }[];
  assert.ok(joined.some((item) => item.owner === workspace));
  assert.equal((await memberApi("/state")).body.operator, false);
  step("invited person made an account and joined the workspace");

  await memberPage.goto(`${origin}/admin`);
  // Next.js repeats a new page heading in its screen reader announcer, so text
  // alone can match twice.
  await memberPage
    .getByRole("heading", { name: "Admin access required" })
    .waitFor();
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
  await memberPage.getByRole("heading", { name: "Password changed" }).waitFor();
  await memberPage.goto(origin);
  await memberPage.waitForURL(`${origin}/`);
  await sessionEnded(otherSession);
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
  const reset = dashboardDocument(resetPage);
  await resetPage.getByLabel("New password").fill(thirdMemberPassword);
  await resetPage.getByRole("button", { name: "Save password" }).click();
  await resetPage.waitForURL(`${origin}/`);
  await reset();
  await sessionEnded(member);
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
