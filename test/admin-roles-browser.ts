import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { chromium, type Page } from "playwright";
import { requestAccountDeletion } from "../src/account-openai.ts";
import { customerGuide } from "../src/customer-guide.ts";
import { operatorRole } from "../src/operator-access.ts";
import { PostgresStore } from "../src/postgres.ts";
import { digest } from "../src/secrets.ts";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { performanceDatabase } from "./performance-database.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
// Real Next production server, Clerk session check, PostgreSQL and Chromium.
// A local server stands in for Clerk's account directory.
// Failures, written before the code:
// - More access than given: a stranger, a viewer or a company token changes
//   something; an admin makes an owner, or changes or removes one; an agent
//   changes roles without approval or spends one approval on another change; a
//   saved role gives access on a self-hosted server.
// - Nobody left: the last owner leaves without a transfer, or two owners leave
//   at the same moment.
// - Old access: a removed person's token, connection, refresh token or open
//   page still works; adding them back revives a token; someone from the server
//   setting comes back by themself; a deleted account keeps its role.
// - Failed lookup: the check lets people in when the roles can't be read, or
//   nobody can be removed while Clerk is down.
// - Wrong person: the email is unverified, unknown, only similar, or moved to
//   another account after it was shown; the account is disabled.
// - Blocked: other people's log reads use up the limit for managing admins.
// - Records and cost: a change has no reason, a repeat is recorded twice, or
//   each check calls Clerk.
const output = "test-results/admin-roles";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const checks: string[] = [];
const check = (name: string) => {
  checks.push(name);
  console.log(`ok - ${name}`);
};

type Account = {
  id: string;
  name: string;
  email: string;
  verified: boolean;
  banned: boolean;
};
const accounts = new Map<string, Account>();
function account(name: string, change: Partial<Account> = {}) {
  const id = `user_${name.toLowerCase()}_${randomUUID().replaceAll("-", "")}`;
  const saved = {
    id,
    name,
    email: `${name.toLowerCase()}@example.test`,
    verified: true,
    banned: false,
    ...change,
  };
  accounts.set(id, saved);
  return saved;
}
const clerkState = { down: false, requests: 0 };
const clerkUser = (user: Account) => ({
  id: user.id,
  object: "user",
  first_name: user.name,
  last_name: "Example",
  banned: user.banned,
  locked: false,
  primary_email_address_id: "idn_fixture",
  email_addresses: [
    {
      id: "idn_fixture",
      object: "email_address",
      email_address: user.email,
      verification: { status: user.verified ? "verified" : "unverified" },
      linked_to: [],
    },
  ],
  phone_numbers: [],
  web3_wallets: [],
  external_accounts: [],
  saml_accounts: [],
  passkeys: [],
  organization_memberships: [],
  public_metadata: {},
  private_metadata: {},
  unsafe_metadata: {},
});
const directory = createServer((request, response) => {
  clerkState.requests++;
  const url = new URL(request.url!, "http://127.0.0.1");
  const answer = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (clerkState.down) return answer(500, { errors: [] });
  const id = url.pathname.match(/^\/v1\/users\/(user_\w+)$/)?.[1];
  if (id) {
    const user = accounts.get(id);
    return user
      ? answer(200, clerkUser(user))
      : answer(404, {
          errors: [{ code: "resource_not_found", message: "not found" }],
        });
  }
  const values = (name: string) =>
    [...url.searchParams]
      .filter(([key]) => key.replace("[]", "") === name)
      .map(([, value]) => value);
  const emails = values("email_address");
  const ids = values("user_id");
  assert(emails.length || ids.length, `Unexpected Clerk request ${url.href}`);
  // Returns similar addresses too, so Lux has to compare them itself.
  const found = [...accounts.values()].filter((user) =>
    emails.length
      ? emails.some((email) => user.email.includes(email))
      : ids.includes(user.id),
  );
  return url.pathname === "/v1/users/count"
    ? answer(200, { object: "total_count", total_count: found.length })
    : answer(200, found.map(clerkUser));
});
await new Promise<void>((resolve) => directory.listen(0, "127.0.0.1", resolve));

const gavin = account("Gavin");
const second = account("Second");
const ana = account("Ana");
const bo = account("Bo");
const cy = account("Cy");
const stranger = account("Stranger");
const unverified = account("Unverified", { verified: false });
const disabled = account("Disabled", { banned: true });
account("Similar", { email: "xana@example.test" });

const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
const browser = await chromium.launch();
const clients: Client[] = [];
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
let releaseSDK!: () => void;
const externalSDK = new Promise<void>((resolve) => {
  releaseSDK = resolve;
});
try {
  process.env.LUX_OPERATOR_USER_IDS = `${gavin.id}, ${second.id}`;
  app = await createHostedHTTPFixture({
    LUX_OPERATOR_USER_IDS: process.env.LUX_OPERATOR_USER_IDS,
    LUX_TEST_CLERK_ORIGIN: `http://127.0.0.1:${(directory.address() as AddressInfo).port}`,
  });
  const { origin, pool } = app;
  const url = (path: string) => `${origin}/api${path}`;
  const csrfs = new Map<string, string>();
  const call = async (
    user: Account,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    if (!csrfs.has(user.id)) {
      const state = await fetch(url("/state"), {
        headers: app!.headers(user.id),
      });
      assert.equal(state.status, 200);
      csrfs.set(user.id, (await state.json()).csrf);
    }
    const response = await fetch(url(path), {
      method,
      redirect: "manual",
      headers: {
        ...app!.headers(user.id),
        "content-type": "application/json",
        "x-lux-csrf": csrfs.get(user.id)!,
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text.startsWith("{") ? JSON.parse(text) : text,
    };
  };
  const put = (by: Account, who: Account, role: string, more = {}) =>
    call(by, "PUT", `/operator/admins/${who.id}`, {
      role,
      reason: "On-call",
      ...more,
    });
  const remove = (by: Account, who: Account) =>
    call(by, "DELETE", `/operator/admins/${who.id}`, { reason: "Left" });
  const expect = async (
    result: Promise<{ status: number; body: { error?: string } }>,
    status: number,
    message?: RegExp,
  ) => {
    const { status: actual, body } = await result;
    assert.equal(actual, status, JSON.stringify(body));
    if (message) assert.match(body.error || "", message);
  };
  const roles = async (by: Account): Promise<Record<string, string>> => {
    const { status, body } = await call(by, "GET", "/operator/admins");
    assert.equal(status, 200, JSON.stringify(body));
    return Object.fromEntries(
      body.admins.map((item: { userId: string; role: string }) => [
        accounts.get(item.userId)!.name,
        item.role,
      ]),
    );
  };
  const clerk = clerkBuildFixture();
  const errors: string[] = [];
  const signedIn = async (user: Account) => {
    const context = await browser.newContext({ deviceScaleFactor: 2 });
    await context.route(`${clerk.issuer}/**`, async (route) => {
      await externalSDK;
      await route.abort();
    });
    // Read before the session is signed. Clerk sends a browser to its own site
    // when the session is older than this.
    const signedInAt = String(Math.floor(Date.now() / 1000));
    await context.addCookies([
      {
        name: "__session",
        value: app!.token(user.id),
        url: origin,
        httpOnly: true,
        sameSite: "Lax",
      },
      { name: "__client_uat", value: signedInAt, url: origin },
    ]);
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    return page;
  };
  const audit = async (page: Page, name: string) => {
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        // Colors fade to the other scheme.
        await page.evaluate(async () => {
          await new Promise(requestAnimationFrame);
          await Promise.all(
            document.getAnimations().map((fade) => fade.finished),
          );
        });
        const file = `${output}/${name}-${width}-${colorScheme}`;
        await page.screenshot({ path: `${file}.png` });
        const report = await checkPage(page, policy);
        // A wrapped account ID can't be measured there, so read its colors.
        const contrast = await reviewUnmeasuredContrast(page, report.findings);
        await writeFile(
          `${file}.json`,
          JSON.stringify({ ...report, contrast }, null, 2),
        );
        assert.deepEqual(
          report.findings.filter(
            (finding) =>
              finding.rule !== "text-contrast" ||
              finding.status !== "unresolved",
          ),
          [],
          file,
        );
        assert.equal(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth,
          ),
          0,
          `${file} scrolls sideways`,
        );
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  const button = (page: Page, name: string) =>
    page.getByRole("button", { name, exact: true });
  const row = (page: Page, user: Account) =>
    // Another row can say this person added someone.
    page.getByRole("row").filter({
      has: page.getByRole("cell", { name: new RegExp(`^${user.email}`) }),
    });
  const admins = async (page: Page) => {
    await page.goto(`${origin}/admin/admins`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .getByRole("heading", { name: "Admins", exact: true })
      .waitFor({ timeout: 15000 });
  };
  const denied = async (page: Page) => {
    await page.goto(`${origin}/admin/admins`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .getByRole("heading", { name: "Admin access required" })
      .waitFor();
  };

  // 1. The people in the server setting are owners from the start.
  assert.deepEqual(await roles(gavin), { Gavin: "owner", Second: "owner" });
  assert.deepEqual(await roles(second), { Gavin: "owner", Second: "owner" });
  await expect(call(stranger, "GET", "/operator/admins"), 403);
  await expect(
    put(stranger, stranger, "viewer", { email: stranger.email }),
    403,
  );
  await expect(
    call(stranger, "POST", "/operator/admins/match", { email: ana.email }),
    403,
  );
  await denied(await signedIn(stranger));
  check("People in the setting are owners; strangers get nothing");

  // 2. An owner adds a viewer by email, and sees the account first.
  const gavinPage = await signedIn(gavin);
  await gavinPage.context().addCookies([
    // A company workspace is open in the dashboard. Admin access is personal.
    {
      name: "lux_workspace",
      value: `workspace:${randomUUID()}`,
      url: origin,
    },
  ]);
  await admins(gavinPage);
  await audit(gavinPage, "owners");
  await button(gavinPage, "Add person").click();
  const email = gavinPage.getByLabel("Email", { exact: true });
  for (const [value, message] of [
    ["nobody@example.test", "No Lux account has verified this email."],
    [unverified.email, "No Lux account has verified this email."],
    // Only part of an address that someone else has verified.
    ["similar@example.test", "No Lux account has verified this email."],
    [disabled.email, "Account access is disabled."],
    [second.email, "This person already has the owner role."],
  ] as const) {
    await email.fill(value);
    await button(gavinPage, "Find account").click();
    await gavinPage.getByRole("alert").getByText(message).waitFor();
  }
  await audit(gavinPage, "add-refused");
  await email.fill("Ana@Example.test");
  await button(gavinPage, "Find account").click();
  await gavinPage.getByText(ana.id, { exact: true }).waitFor();
  assert(await gavinPage.getByText("Ana Example", { exact: true }).isVisible());
  assert(
    await gavinPage.getByRole("radio", { name: /^Viewer/ }).isChecked(),
    "The lowest role is chosen first.",
  );
  assert.equal((await call(ana, "GET", "/operator/admins")).status, 403);
  await audit(gavinPage, "add-matched");
  await gavinPage.getByLabel("Reason", { exact: true }).fill("Helps support");
  await button(gavinPage, "Add").click();
  await row(gavinPage, ana).getByText("Viewer").waitFor();
  assert.deepEqual(await roles(ana), {
    Gavin: "owner",
    Second: "owner",
    Ana: "viewer",
  });
  check("An owner adds a verified account, shown first; it works at once");

  // The page and the action both use the account that was shown.
  await expect(put(gavin, bo, "viewer"), 400, /email/i);
  await expect(put(gavin, bo, "viewer", { email: cy.email }), 409);
  await expect(put(gavin, bo, "viewer", { email: bo.email, reason: " " }), 400);
  [bo.email, cy.email] = [cy.email, bo.email];
  await expect(
    put(gavin, bo, "viewer", { email: "bo@example.test" }),
    409,
    /different account/,
  );
  [bo.email, cy.email] = [cy.email, bo.email];
  await expect(put(gavin, disabled, "viewer", { email: disabled.email }), 403);
  check("A moved, wrong or missing email, or no reason, adds nobody");

  // 3. A viewer reads everything and changes nothing.
  const reads = ["/operator/logs/search"];
  const sample = (path: string) =>
    path
      .replace("{userId}", stranger.id)
      .replace("{id}", "00000000-0000-4000-8000-000000000000");
  const operations = customerGuide.operations.filter(
    ([, path]) =>
      path!.startsWith("/operator/") &&
      // Reads GitHub, which this test doesn't stand in for.
      path !== "/operator/ci",
  );
  const viewerResults: Record<string, number> = {};
  await pool.query("DELETE FROM lux_operational_limits");
  for (const [method, path] of operations) {
    const result = await call(
      ana,
      method!,
      sample(path!),
      method === "GET" ? undefined : {},
    );
    viewerResults[`${method} ${path}`] = result.status;
    if (method === "GET" || reads.includes(path!)) {
      // A run's owner can still keep it private, from an owner of Lux too.
      const same = await call(
        gavin,
        method!,
        sample(path!),
        method === "GET" ? undefined : {},
      );
      assert.notEqual(result.status, 429, `${method} ${path}`);
      assert.equal(result.status, same.status, `${method} ${path}`);
      assert.equal(result.body.error, same.body.error, `${method} ${path}`);
    } else {
      assert.equal(result.status, 403, `${method} ${path}`);
      assert.equal(result.body.error, "Viewers can't make changes.");
    }
  }
  assert(Object.keys(viewerResults).length > 15);
  const anaPage = await signedIn(ana);
  await admins(anaPage);
  assert.equal(await anaPage.locator("main button").count(), 0);
  await audit(anaPage, "viewer");
  check("A viewer can use every read and no change");

  // 4. An admin does everything except change or make owners.
  await button(gavinPage, `Change role for ${ana.email}`).click();
  await gavinPage.getByRole("radio", { name: /^Admin/ }).click();
  await gavinPage.getByLabel("Reason", { exact: true }).fill("On-call");
  await audit(gavinPage, "change-role");
  await gavinPage
    .locator("#operator-dialog")
    .getByRole("button", { name: "Change role", exact: true })
    .click();
  await row(gavinPage, ana).getByText("Admin", { exact: true }).waitFor();
  await admins(anaPage);
  await button(anaPage, "Add person").click();
  await anaPage.getByLabel("Email", { exact: true }).fill(bo.email);
  await button(anaPage, "Find account").click();
  await anaPage.getByText(bo.id, { exact: true }).waitFor();
  assert.equal(await anaPage.getByRole("radio", { name: /^Owner/ }).count(), 0);
  await anaPage.getByLabel("Reason", { exact: true }).fill("On-call");
  await button(anaPage, "Add").click();
  await row(anaPage, bo).waitFor();
  for (const owner of [gavin, second])
    assert.equal(await row(anaPage, owner).getByRole("button").count(), 0);
  await audit(anaPage, "admin");
  assert.equal((await put(ana, bo, "admin")).status, 200);
  assert.equal((await put(ana, bo, "viewer")).status, 200);
  const onlyOwners = /Only an owner/;
  await expect(put(ana, bo, "owner"), 403, onlyOwners);
  await expect(put(ana, ana, "owner"), 403, onlyOwners);
  await expect(put(ana, cy, "owner", { email: cy.email }), 403, onlyOwners);
  await expect(put(ana, bo, "owner", { transfer: true }), 403, onlyOwners);
  await expect(put(ana, gavin, "admin"), 403, onlyOwners);
  await expect(put(ana, gavin, "viewer"), 403, onlyOwners);
  await expect(remove(ana, gavin), 403, onlyOwners);
  assert.equal((await roles(gavin)).Gavin, "owner");
  check("An admin manages admins and viewers but never owners");

  // 5. There is always an owner.
  const both = await Promise.all([
    put(gavin, gavin, "admin"),
    put(second, second, "admin"),
  ]);
  assert.deepEqual(both.map((result) => result.status).sort(), [200, 409]);
  const [owner, other] =
    both[0].status === 409 ? [gavin, second] : [second, gavin];
  const last = /Transfer ownership first/;
  await expect(put(owner, owner, "admin"), 409, last);
  await expect(put(owner, owner, "viewer"), 409, last);
  await expect(remove(owner, owner), 409, last);
  await expect(put(owner, owner, "owner", { transfer: true }), 409);
  // The setting still names both, and no longer decides.
  assert.equal((await roles(owner))[other.name], "admin");
  const ownerPage = await signedIn(owner);
  await admins(ownerPage);
  await button(ownerPage, "Transfer ownership").click();
  await ownerPage.getByRole("combobox", { name: "New owner" }).click();
  await ownerPage.getByRole("option", { name: other.email }).click();
  await ownerPage.getByLabel("Reason", { exact: true }).fill("Handover");
  await audit(ownerPage, "transfer");
  await button(ownerPage, "Transfer").click();
  await row(ownerPage, other).getByText("Owner", { exact: true }).waitFor();
  await row(ownerPage, owner).getByText("Admin", { exact: true }).waitFor();
  await expect(put(owner, owner, "owner"), 403, onlyOwners);
  // Give it back to continue as Gavin, with several owners again.
  if (other !== gavin)
    assert.equal(
      (await put(other, gavin, "owner")).status,
      200,
      "An owner can add an owner.",
    );
  if ((await roles(gavin)).Second === "owner")
    assert.equal((await put(gavin, second, "admin")).status, 200);
  assert.deepEqual(await roles(gavin), {
    Gavin: "owner",
    Second: "admin",
    Ana: "admin",
    Bo: "viewer",
  });
  check("The last owner must transfer; two owners can't leave together");

  // 6. Removing someone ends their access on the next request.
  const token = async (user: Account, scopes: string[], name: string) => {
    const created = await call(user, "POST", "/tokens", {
      name,
      scopes,
      expiresInDays: 1,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.token as string;
  };
  const api = (
    bearer: string,
    path: string,
    init: RequestInit = {},
    headers: Record<string, string> = {},
  ) =>
    fetch(url(`/v1${path}`), {
      ...init,
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        ...headers,
      },
    });
  const allowance = {
    method: "PUT",
    body: JSON.stringify({
      concurrentRuns: 2,
      monthlyCents: 100,
      reason: "Test",
    }),
  };
  const boToken = await token(bo, ["read", "observe"], "Logs");
  const boPersonal = await token(bo, ["read"], "Personal");
  await expect(
    call(stranger, "POST", "/tokens", {
      name: "Logs",
      scopes: ["observe"],
      expiresInDays: 1,
    }),
    403,
  );
  const callback = "http://127.0.0.1:9/callback";
  const post = (path: string, body: Record<string, string>) =>
    fetch(origin + path, { method: "POST", body: new URLSearchParams(body) });
  const client = await (
    await fetch(`${origin}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Log reader",
        redirect_uris: [callback],
        grant_types: ["authorization_code", "refresh_token"],
        scope: "lux:read lux:observe",
      }),
    })
  ).json();
  const verifier = randomBytes(32).toString("base64url");
  const boPage = await signedIn(bo);
  let code: string | null = null;
  await boPage.route(`${callback}**`, (route) => {
    code = new URL(route.request().url()).searchParams.get("code");
    return route.fulfill({ body: "Connected" });
  });
  await boPage.goto(
    `${origin}/oauth/authorize?${new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: callback,
      response_type: "code",
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      resource: `${origin}/api/v1`,
      scope: "lux:read lux:observe",
    })}`,
    { waitUntil: "domcontentloaded" },
  );
  await boPage.getByRole("button", { name: /^(Connect|Allow)/ }).click();
  await boPage.getByText("Connected", { exact: true }).waitFor();
  const grant = await (
    await post("/oauth/token", {
      grant_type: "authorization_code",
      client_id: client.client_id,
      code: code!,
      redirect_uri: callback,
      code_verifier: verifier,
      resource: `${origin}/api/v1`,
    })
  ).json();
  for (const bearer of [boToken, grant.access_token])
    assert.equal((await api(bearer, "/operator/health")).status, 200);
  await admins(boPage);
  await button(gavinPage, "Cancel")
    .click({ timeout: 500 })
    .catch(() => {});
  await admins(gavinPage);
  await button(gavinPage, `Remove ${bo.email}`).click();
  await gavinPage.getByLabel("Reason", { exact: true }).fill("Left the team");
  await audit(gavinPage, "remove");
  await button(gavinPage, "Remove").click();
  // The dialog closes once the change is saved, and hides the rows until then.
  await gavinPage.locator("#operator-dialog").waitFor({ state: "detached" });
  await row(gavinPage, bo).waitFor({ state: "detached" });
  for (const bearer of [boToken, grant.access_token])
    assert.equal((await api(bearer, "/operator/health")).status, 401);
  const refreshed = await post("/oauth/token", {
    grant_type: "refresh_token",
    client_id: client.client_id,
    refresh_token: grant.refresh_token,
    resource: `${origin}/api/v1`,
  });
  assert.equal(refreshed.status, 400);
  assert.equal((await refreshed.json()).error, "invalid_grant");
  assert.equal((await api(boPersonal, "/projects")).status, 200);
  await expect(call(bo, "GET", "/operator/health"), 403);
  await denied(boPage);
  const add = await put(gavin, bo, "viewer", { email: bo.email });
  assert.equal(add.status, 200);
  for (const bearer of [boToken, grant.access_token])
    assert.equal((await api(bearer, "/operator/health")).status, 401);
  check("A removed person's token, connection and page stop; none come back");

  // A lower role applies to tokens that already exist.
  const anaToken = await token(ana, ["observe"], "On-call");
  const change = `/operator/accounts/${stranger.id}/allowance`;
  const asked = await api(anaToken, change, allowance);
  assert.equal(asked.status, 403);
  assert((await asked.json()).approval, "An admin's agent asks for approval.");
  assert.equal((await put(gavin, ana, "viewer")).status, 200);
  const refused = await (await api(anaToken, change, allowance)).json();
  assert.equal(refused.error, "Viewers can't make changes.");
  assert.equal((await api(anaToken, change)).status, 200);
  check("A lower role applies to existing tokens at once");

  // 7. An agent needs approval for each change, and its owner's role.
  const connect = async (bearer: string) => {
    const mcp = new Client({ name: "roles-fixture", version: "1" });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${bearer}` } },
      }),
    );
    clients.push(mcp);
    return mcp;
  };
  const tool = async (
    mcp: Client,
    name: string,
    args: Record<string, unknown> = {},
  ) => {
    const result = await mcp.callTool({ name, arguments: args });
    const content = result.content as { text?: string }[];
    const parsed = JSON.parse(content[0]?.text || "null");
    return {
      status: parsed.status,
      result: parsed.result,
      error: parsed.result?.error ?? parsed.error,
      approval: parsed.result?.approval,
    };
  };
  const agent = await connect(
    await token(gavin, ["read", "observe"], "Release helper"),
  );
  const { tools } = await agent.listTools();
  const hints = Object.fromEntries(
    tools.map((entry) => [entry.name, entry.annotations?.readOnlyHint]),
  );
  assert.equal(hints.lux_get_operator_admins, true);
  assert.equal(hints.lux_post_operator_admins_match, true);
  assert.equal(hints.lux_put_operator_admins_by_user_id, false);
  assert.equal(hints.lux_delete_operator_admins_by_user_id, false);
  assert.equal(hints.lux_call, false);
  const listed = await tool(agent, "lux_get_operator_admins");
  assert.deepEqual(listed.result.you, { userId: gavin.id, role: "owner" });
  const matched = await tool(agent, "lux_post_operator_admins_match", {
    body: { email: cy.email },
  });
  assert.equal(matched.result?.userId, cy.id, JSON.stringify(matched));
  const addCy = (body = {}) =>
    tool(agent, "lux_put_operator_admins_by_user_id", {
      userId: cy.id,
      body: { role: "admin", reason: "New hire", email: cy.email, ...body },
    });
  const request = await addCy();
  assert.equal(request.status, 403);
  assert.equal((await roles(gavin)).Cy, undefined);
  await gavinPage.goto(request.approval.url, { waitUntil: "domcontentloaded" });
  await gavinPage
    .getByRole("heading", { name: "Change who can use Lux admin" })
    .waitFor();
  for (const fact of [cy.email, "Cy Example", cy.id, "Admin", "New hire"])
    await gavinPage.getByText(fact, { exact: true }).waitFor();
  await audit(gavinPage, "approval");
  await button(gavinPage, "Approve").click();
  await gavinPage.getByRole("status").waitFor();
  const promoted = await addCy({ role: "owner" });
  assert.equal(promoted.status, 403);
  assert.notEqual(promoted.approval.id, request.approval.id);
  assert.equal((await addCy()).status, 200);
  assert.equal((await roles(gavin)).Cy, "admin");
  const approve = async (approvalUrl: string) => {
    await gavinPage.goto(approvalUrl, { waitUntil: "domcontentloaded" });
    await button(gavinPage, "Approve").click();
    await gavinPage.getByRole("status").waitFor();
  };
  const removeCy = (reason: string) =>
    tool(agent, "lux_delete_operator_admins_by_user_id", {
      userId: cy.id,
      body: { reason },
    });
  const removal = await removeCy("Left");
  assert.equal(removal.status, 403);
  await approve(removal.approval.url);
  assert.notEqual(
    (await removeCy("Another reason")).approval.id,
    removal.approval.id,
  );
  assert.equal((await removeCy("Left")).status, 200);
  assert.equal((await roles(gavin)).Cy, undefined);
  const viewerAgent = await connect(anaToken);
  const viewerAsk = await tool(
    viewerAgent,
    "lux_put_operator_admins_by_user_id",
    { userId: bo.id, body: { role: "admin", reason: "Please" } },
  );
  assert.equal(viewerAsk.status, 403);
  assert.equal(viewerAsk.approval, undefined);
  check("An agent needs one approval for each exact change");

  // 8. A company workspace has no admin access, even for an owner of Lux.
  const company = `workspace:${randomUUID()}`;
  await pool.query(
    "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Example',$2)",
    [company, `clerk:${gavin.id}`],
  );
  await pool.query(
    "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,'admin')",
    [randomUUID(), company, `clerk:${gavin.id}`],
  );
  await expect(
    call(gavin, "GET", "/operator/admins", undefined, {
      "x-lux-workspace": company,
    }),
    403,
  );
  const serviceToken = `lux_${randomBytes(32).toString("base64url")}`;
  await pool.query(
    "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,'Company',$3,$4,now()+interval '1 hour')",
    [randomUUID(), company, digest(serviceToken), ["read", "observe"]],
  );
  assert((await api(serviceToken, "/operator/admins")).status >= 401);
  check("A company workspace has no admin access");

  // Everyone shares the limit on log reads. It must not block a removal.
  await pool.query(
    "INSERT INTO lux_operational_limits(owner,daily_count,window_count) VALUES('operator-records',2000,0) ON CONFLICT(owner) DO UPDATE SET day=CURRENT_DATE,daily_count=2000",
  );
  await expect(call(gavin, "GET", "/operator/accounts"), 429);
  assert.equal((await roles(gavin)).Gavin, "owner");
  await pool.query("DELETE FROM lux_operational_limits");
  check("A used-up log limit doesn't block managing admins");

  // 9. Checking access never calls Clerk, and a failed check gives none.
  const before = clerkState.requests;
  for (let index = 0; index < 5; index++)
    assert.equal((await call(gavin, "GET", "/operator/health")).status, 200);
  assert.equal(clerkState.requests, before);
  await pool.query("ALTER TABLE lux_operators RENAME TO lux_operators_away");
  try {
    for (const user of [gavin, second, ana, bo, stranger]) {
      await expect(call(user, "GET", "/operator/health"), 403);
      await expect(put(user, stranger, "owner"), 403);
    }
    await denied(gavinPage);
    // Everything else in the dashboard still works.
    assert.equal((await call(gavin, "GET", "/projects")).status, 200);
  } finally {
    await pool.query("ALTER TABLE lux_operators_away RENAME TO lux_operators");
  }
  assert.equal((await call(gavin, "GET", "/operator/health")).status, 200);
  check("A failed role check gives no access; checks never call Clerk");

  clerkState.down = true;
  await admins(gavinPage);
  await gavinPage.getByText(bo.id).first().waitFor();
  assert.equal((await remove(gavin, bo)).status, 200);
  await expect(call(bo, "GET", "/operator/health"), 403);
  clerkState.down = false;
  check("Someone can be removed while Clerk is down");

  // 10. Someone from the setting stays removed; a deleted account loses its role.
  assert.equal((await remove(gavin, second)).status, 200);
  await expect(call(second, "GET", "/operator/admins"), 403);
  assert.deepEqual(await roles(gavin), { Gavin: "owner", Ana: "viewer" });
  await requestAccountDeletion(new PostgresStore(`clerk:${ana.id}`, pool));
  assert.deepEqual(await roles(gavin), { Gavin: "owner" });
  await expect(remove(gavin, gavin), 409, last);
  await expect(put(gavin, ana, "viewer", { email: ana.email }), 409, /deleted/);
  check("A removed person and a deleted account stay out");

  // 11. A saved role means nothing on a self-hosted server.
  const local = `local:${randomUUID()}`;
  await pool.query(
    "INSERT INTO lux_operators(owner,role) VALUES($1,'owner'),('local:owner',NULL)",
    [local],
  );
  process.env.LUX_IDENTITY = "local";
  try {
    assert.equal(await operatorRole(new PostgresStore(local, pool)), null);
    assert.equal(
      await operatorRole(new PostgresStore("local:owner", pool)),
      "owner",
    );
  } finally {
    delete process.env.LUX_IDENTITY;
  }
  check("Saved roles don't apply on a self-hosted server");

  // 12. Every change is recorded once, with who did it and why.
  const record = async () =>
    (
      await pool.query(
        "SELECT owner,actor,reason,previous_role,new_role FROM lux_operator_audit ORDER BY id",
      )
    ).rows;
  const history = await record();
  assert(
    history.every(
      (entry) => entry.reason.trim() && entry.previous_role !== entry.new_role,
    ),
  );
  const named = (value: string) => accounts.get(value.slice(6))!.name;
  const saved = history.map(
    (entry) =>
      `${named(entry.actor)}: ${named(entry.owner)} ${entry.previous_role} > ${entry.new_role} (${entry.reason})`,
  );
  for (const line of [
    "Gavin: Ana null > viewer (Helps support)",
    "Gavin: Ana viewer > admin (On-call)",
    "Ana: Bo null > viewer (On-call)",
    "Gavin: Bo viewer > null (Left the team)",
    "Gavin: Cy null > admin (New hire)",
    "Gavin: Cy admin > null (Left)",
    "Ana: Ana viewer > null (Account deleted)",
  ])
    assert(saved.includes(line), `${line}\n${saved.join("\n")}`);
  assert.equal((await put(gavin, gavin, "owner")).status, 200);
  assert.equal((await record()).length, history.length);
  check("Each change is recorded once with a reason");

  assert.deepEqual(errors, []);
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        synthetic: true,
        productionServer: true,
        command: "node test/admin-roles-browser.ts",
        viewports: [390, 1440],
        colorSchemes: ["light", "dark"],
        checks,
        viewerResults,
        history: saved,
      },
      null,
      2,
    ),
  );
} finally {
  releaseSDK();
  for (const client of clients) await client.close();
  for (const context of browser.contexts())
    await context.unrouteAll({ behavior: "ignoreErrors" });
  await browser.close();
  await app?.close();
  await database.close();
  directory.close();
}
