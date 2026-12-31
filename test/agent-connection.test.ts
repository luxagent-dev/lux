import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  registerClient,
  registeredClient,
  authorizationRequest,
  consentTicket,
  readConsent,
  approveConnection,
  exchangeToken,
  authenticateOAuth,
  revokeOAuth,
  resourceMetadata,
  authorizationMetadata,
  oauthScopes,
  authChallenge,
} from "../src/agent-oauth.ts";
import { oauthForm } from "../src/oauth-http.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import {
  customerMCP,
  callCustomerTool,
  mcpOperations,
} from "../src/customer-mcp.ts";
import { authenticateCustomer, createToken } from "../src/customer-access.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";
import { requestAccountDeletion } from "../src/account-openai.ts";
import { customerGuide } from "../src/customer-guide.ts";
import { UserError } from "../src/domain.ts";
import { checkLastUsed } from "./last-used-fixture.ts";
import { performanceDatabase } from "./performance-database.ts";

process.env.APP_ORIGIN = "https://lux.example.test";
process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.LUX_CSRF_SECRET = randomBytes(32).toString("hex");
const resource = "https://lux.example.test/mcp";
// The process keeps its first database connection, so the tests share one.
let db: Awaited<ReturnType<typeof performanceDatabase>>;
before(async () => {
  db = await performanceDatabase();
  process.env.DATABASE_URL = db.url;
});
after(() => db.close());
const verifier = randomBytes(32).toString("base64url");
const client = registerClient({
  client_name: "Test agent",
  grant_types: ["authorization_code", "refresh_token"],
  redirect_uris: ["http://127.0.0.1:9999/callback"],
});
function parameters(changes: Record<string, string> = {}) {
  return new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: client.redirect_uris[0]!,
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    resource,
    state: "preserve-this-state",
    ...changes,
  });
}
const verifyAccount = async () => {};

test("OAuth discovery, public registration, callback binding, PKCE, resource and consent protection", async () => {
  assert.equal(
    authorizationMetadata().registration_endpoint,
    "https://lux.example.test/oauth/register",
  );
  assert.deepEqual(
    resourceMetadata().scopes_supported,
    oauthScopes.filter((scope) => scope !== "lux:observe"),
  );
  assert.equal(registeredClient(client.client_id).client_name, "Test agent");
  assert.throws(() => registeredClient(client.client_id + "a"));
  assert.throws(
    () =>
      registerClient({
        redirect_uris: Array(3).fill(
          "https://example.com/" + "界".repeat(1200),
        ),
      }),
    /shorter callback URLs/,
  );
  for (const redirect of [
    "http://evil.test/callback",
    "javascript:alert(1)",
    "https://user:pass@evil.test",
    "https://good.test/#fragment",
  ])
    assert.throws(() => registerClient({ redirect_uris: [redirect] }));
  assert.throws(() =>
    registerClient({
      redirect_uris: ["https://good.test"],
      token_endpoint_auth_method: "client_secret_basic",
    }),
  );
  for (const fields of [
    { redirect_uri: "https://evil.test" },
    { code_challenge_method: "plain" },
    { code_challenge: "short" },
    { resource: "https://other.test/mcp" },
    { scope: "openid" },
    { response_type: "token" },
  ] as Record<string, string>[])
    assert.throws(() => authorizationRequest(parameters(fields)));
  const duplicate = parameters();
  duplicate.append("resource", resource);
  assert.throws(() => authorizationRequest(duplicate));
  const request = authorizationRequest(parameters());
  const ticket = consentTicket("clerk:alice", request);
  assert.deepEqual(readConsent(ticket, "clerk:alice"), request);
  assert.throws(() => readConsent(ticket, "clerk:bob"));
  assert.throws(() => readConsent(ticket + "a", "clerk:alice"));
  const response = authChallenge(
    new Request(resource),
    new Response(null, { status: 401 }),
  );
  assert.match(
    response.headers.get("WWW-Authenticate")!,
    /oauth-protected-resource\/mcp/,
  );
  await assert.rejects(
    oauthForm(
      new Request(resource, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "code=a&code=b",
      }),
    ),
  );
  await assert.rejects(
    oauthForm(
      new Request(resource, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "x=" + "a".repeat(48000),
      }),
    ),
  );
});

test("the guide and MCP list private repository options only when available", async (t) => {
  const settings = {
    GITHUB_APP_SLUG: "lux-test",
    GITHUB_APP_ID: "123",
    GITHUB_APP_CLIENT_ID: "client",
    GITHUB_APP_CLIENT_SECRET: "test",
    GITHUB_APP_PRIVATE_KEY: "test",
    GITHUB_APP_WEBHOOK_SECRET: "test",
    LUX_PRIVATE_REPOSITORIES: "",
  };
  for (const [name, value] of Object.entries(settings)) {
    const before = process.env[name];
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
    process.env[name] = value;
  }
  const access = {
    owner: "clerk:alice",
    id: randomUUID(),
    scopes: ["read", "write", "credentials"],
  };
  const sdk = new Client({ name: "Lux test client", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    fetch: async (input, init) =>
      customerMCP(new Request(input, init), access, hostedAPI),
  });
  t.after(() => sdk.close());
  await sdk.connect(transport);
  const check = async (enabled: boolean) => {
    const response = await hostedAPI(
      new Request("https://lux.example.test/api/v1"),
      access.owner,
      access,
    );
    const guide: typeof customerGuide = await response.json();
    assert.match(guide.repositories, /public GitHub repository/);
    assert.equal(guide.repositories.includes("/repositories/private"), enabled);
    assert.equal(
      guide.repositories.includes("privateRepository.lost"),
      enabled,
    );
    assert.equal("POST /repositories/private" in guide.inputSchemas, enabled);
    const { tools } = await sdk.listTools();
    const names = new Set(tools.map((tool) => tool.name));
    assert(names.has("lux_get_repositories_branches"));
    for (const [path, name] of [
      ["/repositories/private", "lux_post_repositories_private"],
      [
        "/repositories/private/branches",
        "lux_get_repositories_private_branches",
      ],
      ["/findings/{id}/code", "lux_get_findings_by_id_code"],
    ] as const) {
      assert.equal(
        guide.operations.some((op) => op[1] === path),
        enabled,
        path,
      );
      assert.equal(names.has(name), enabled, name);
    }
  };
  await check(false);
  process.env.LUX_PRIVATE_REPOSITORIES = "on";
  await check(true);
  delete process.env.GITHUB_APP_ID;
  await check(false);
});

test("MCP SDK discovery and tool schemas cover the customer guide with no arbitrary API proxy", async () => {
  assert.equal(mcpOperations.length, customerGuide.operations.length);
  for (const operation of mcpOperations) {
    if (["POST", "PUT"].includes(operation.method))
      assert(operation.tool.inputSchema.properties.body, operation.tool.name);
  }
  assert.equal(
    new Set(mcpOperations.map((entry) => entry.tool.name)).size,
    mcpOperations.length,
  );
  const access = { owner: "clerk:alice", id: randomUUID(), scopes: ["read"] };
  const sdk = new Client({ name: "Lux test client", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    fetch: async (input, init) =>
      customerMCP(new Request(input, init), access, async (request, owner) =>
        Response.json({ path: new URL(request.url).pathname, owner }),
      ),
  });
  try {
    await sdk.connect(transport);
    // An agent that only has this connection must learn where the docs are.
    const docs = "https://docs.luxagent.dev/llms.txt";
    assert(sdk.getInstructions()?.includes(docs));
    assert(customerGuide.documentation.includes(docs));
    const listed = await sdk.listTools();
    assert(listed.tools.length > 5);
    assert(listed.tools.every((tool) => tool.annotations?.readOnlyHint));
    const result = await sdk.callTool({
      name: "lux_get_account",
      arguments: {},
    });
    assert.match(JSON.stringify(result), /clerk:alice/);
    const denied = await sdk.callTool({
      name: "lux_post_agents",
      arguments: { body: {}, idempotencyKey: randomUUID() },
    });
    assert.equal(denied.isError, true);
    assert.equal(
      (await callCustomerTool("lux_get_admin", {}, access)).isError,
      true,
    );
    assert.equal(
      (
        await callCustomerTool(
          "lux_get_projects_by_id",
          { id: "../tokens" },
          access,
        )
      ).isError,
      true,
    );
  } finally {
    await sdk.close();
  }
});

test(
  "OAuth codes, refresh rotation, disconnect, account isolation, MCP writes and durable retries on PostgreSQL",
  { timeout: 120000 },
  async () => {
    const pool = database();
    const alice = new PostgresStore("clerk:alice");
    const bob = new PostgresStore("clerk:bob");
    async function code(owner = alice, changes: Record<string, string> = {}) {
      const ticket = consentTicket(
        owner.owner,
        authorizationRequest(parameters(changes)),
      );
      const redirect = new URL(await approveConnection(owner, ticket));
      assert.equal(redirect.searchParams.get("state"), "preserve-this-state");
      assert.equal(redirect.searchParams.get("iss"), process.env.APP_ORIGIN);
      await assert.rejects(approveConnection(owner, ticket), /already used/);
      return redirect.searchParams.get("code")!;
    }
    const exchange = (code: string, changes: Record<string, string> = {}) =>
      exchangeToken(
        {
          client_id: client.client_id,
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: client.redirect_uris[0]!,
          resource,
          ...changes,
        },
        verifyAccount,
      );
    const refresh = (
      token: string | undefined,
      changes: Record<string, string> = {},
    ) =>
      exchangeToken(
        {
          client_id: client.client_id,
          grant_type: "refresh_token",
          refresh_token: token!,
          resource,
          ...changes,
        },
        verifyAccount,
      );
    const request = (token: string, endpoint = resource) =>
      new Request(endpoint, { headers: { authorization: `Bearer ${token}` } });
    const browser = (
      owner: string,
      path: string,
      method = "GET",
      body?: unknown,
    ) =>
      hostedAPI(
        new Request(`https://lux.example.test/api${path}`, {
          method,
          headers: {
            origin: process.env.APP_ORIGIN!,
            "x-lux-csrf": csrf(owner),
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        owner,
      );
    try {
      const codeOnlyOwner = new PostgresStore("clerk:codeonly");
      const codeOnly = registerClient({ redirect_uris: client.redirect_uris });
      assert.deepEqual(codeOnly.grant_types, ["authorization_code"]);
      const codeOnlyTokens = await exchange(
        await code(codeOnlyOwner, { client_id: codeOnly.client_id }),
        { client_id: codeOnly.client_id },
      );
      assert.equal(codeOnlyTokens.refresh_token, undefined);
      const codeOnlyAccess = await authenticateOAuth(
        request(codeOnlyTokens.access_token),
      );
      const codeOnlyList = await (
        await browser(codeOnlyOwner.owner, "/connections")
      ).json();
      assert(
        codeOnlyList.some(
          (item: { id: string }) => item.id === codeOnlyAccess.id,
        ),
      );
      await assert.rejects(
        refresh("invalid", { client_id: codeOnly.client_id }),
        /not registered for this grant type/,
      );
      assert.equal(
        (
          await browser(
            codeOnlyOwner.owner,
            `/connections/${codeOnlyAccess.id}`,
            "DELETE",
          )
        ).status,
        200,
      );
      await assert.rejects(
        authenticateOAuth(request(codeOnlyTokens.access_token)),
      );
      const firstCode = await code();
      await assert.rejects(
        exchange(firstCode, { code_verifier: "a".repeat(43) }),
        /PKCE/,
      );
      await assert.rejects(
        exchange(firstCode, { redirect_uri: "https://evil.test" }),
        /callback/,
      );
      await assert.rejects(
        exchange(firstCode, { resource: "https://evil.test" }),
        /resource/,
      );
      const tokens = await exchange(firstCode);
      const access = await authenticateCustomer(request(tokens.access_token));
      assert.equal(access.owner, alice.owner);
      assert.equal(
        (
          await authenticateCustomer(
            new Request(resource, {
              headers: { authorization: `bearer ${tokens.access_token}` },
            }),
          )
        ).owner,
        alice.owner,
      );
      await assert.rejects(
        authenticateOAuth(
          new Request(resource, {
            headers: { authorization: `Basic  ${tokens.access_token}` },
          }),
        ),
      );
      await assert.rejects(
        authenticateOAuth(
          request(
            tokens.access_token,
            "https://lux.example.test/api/v1/account",
          ),
        ),
      );
      await assert.rejects(exchange(firstCode), /reused/);
      await assert.rejects(authenticateOAuth(request(tokens.access_token)));
      const expiredCode = await code();
      await pool.query(
        "UPDATE lux_agent_connections SET code_expires_at=now()-interval '1 second' WHERE code_used=false",
      );
      await assert.rejects(exchange(expiredCode), /expired/);
      const restResource = "https://lux.example.test/api/v1";
      const rest = await exchange(
        await code(alice, { resource: restResource, scope: "lux:read" }),
        { resource: restResource },
      );
      assert.deepEqual(
        (
          await authenticateCustomer(
            request(rest.access_token, `${restResource}/account`),
          )
        ).scopes,
        ["read"],
      );
      await assert.rejects(authenticateOAuth(request(rest.access_token)));
      const foreignClient = registerClient({
        grant_types: ["authorization_code", "refresh_token"],
        redirect_uris: ["https://another.example.test/callback"],
      });
      const boundCode = await code();
      await assert.rejects(
        exchange(boundCode, { client_id: foreignClient.client_id }),
        /invalid/,
      );
      const boundTokens = await exchange(boundCode);
      assert(boundTokens.refresh_token);
      await assert.rejects(
        refresh(boundTokens.refresh_token, {
          client_id: foreignClient.client_id,
        }),
        /invalid/,
      );
      await assert.rejects(refresh(boundTokens.refresh_token + "a"), /invalid/);
      await revokeOAuth({
        client_id: foreignClient.client_id,
        token: boundTokens.refresh_token,
      });
      await authenticateOAuth(request(boundTokens.access_token));
      const blockedParams = {
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: boundTokens.refresh_token,
        resource,
      };
      await assert.rejects(
        exchangeToken(blockedParams, async () => {
          throw new UserError("Account disabled", 403);
        }),
        /disabled/,
      );
      await authenticateOAuth(request(boundTokens.access_token));
      const second = await exchange(await code());
      await assert.rejects(
        refresh(second.refresh_token, { scope: "lux:admin" }),
      );
      const rotated = await refresh(second.refresh_token, {
        scope: "lux:read",
      });
      assert.deepEqual(
        (await authenticateOAuth(request(rotated.access_token))).scopes,
        ["read"],
      );
      await assert.rejects(authenticateOAuth(request(second.access_token)));
      await assert.rejects(refresh(second.refresh_token), /reused/);
      await assert.rejects(authenticateOAuth(request(rotated.access_token)));
      const simultaneous = await exchange(await code());
      const outcomes = await Promise.allSettled([
        refresh(simultaneous.refresh_token),
        refresh(simultaneous.refresh_token),
      ]);
      assert.equal(
        outcomes.filter((result) => result.status === "fulfilled").length,
        1,
      );
      const third = await exchange(await code());
      const active = await authenticateOAuth(request(third.access_token));
      // An authorization from a laptop must never verify a fresh Mac setup.
      const setupId = randomUUID();
      const setup = { id: setupId, deviceName: "Mac mini" };
      const setupPath = `/connection-requests/${setupId}`;
      assert.equal(
        (await browser(alice.owner, "/connection-requests", "POST", setup))
          .status,
        201,
      );
      assert.equal(
        (await browser(alice.owner, "/connection-requests", "POST", setup))
          .status,
        201,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM lux_connection_requests WHERE owner=$1",
            [alice.owner],
          )
        ).rows[0].n,
        1,
      );
      assert.equal(
        (await (await browser(alice.owner, setupPath)).json()).status,
        "waiting",
      );
      await assert.rejects(browser(bob.owner, setupPath), /not found/i);
      assert.equal(
        (
          await callCustomerTool(
            "lux_get_connection_requests_by_id",
            { id: setupId },
            { ...active, id: randomUUID() },
          )
        ).isError,
        true,
      );
      assert.equal(
        (await (await browser(alice.owner, setupPath)).json()).status,
        "waiting",
      );
      const proof = await callCustomerTool(
        "lux_get_connection_requests_by_id",
        { id: setupId },
        active,
      );
      assert(!proof.isError, JSON.stringify(proof));
      const proofData = JSON.parse(
        (proof.content[0] as { text: string }).text,
      ).result;
      assert.equal(proofData.status, "ready");
      assert.equal(proofData.connection.id, active.id);
      assert.equal(proofData.deviceName, "Mac mini");
      assert.equal(
        (await (await browser(alice.owner, setupPath)).json()).status,
        "ready",
      );
      const again = await callCustomerTool(
        "lux_get_connection_requests_by_id",
        { id: setupId },
        active,
      );
      assert.equal(
        JSON.parse((again.content[0] as { text: string }).text).result
          .verifiedAt,
        proofData.verifiedAt,
      );
      const competing = await exchange(await code());
      const competingAccess = await authenticateOAuth(
        request(competing.access_token),
      );
      assert.equal(
        (
          await callCustomerTool(
            "lux_get_connection_requests_by_id",
            { id: setupId },
            competingAccess,
          )
        ).isError,
        true,
      );
      const named = (
        await (await browser(alice.owner, "/connections")).json()
      ).find((item: { id: string }) => item.id === active.id);
      assert.equal(named.device_name, "Mac mini");
      assert(named.mcp_verified_at);
      assert.equal(
        (await pool.query("SELECT count(*)::int AS n FROM lux_jobs")).rows[0].n,
        0,
      );
      const expiredSetupId = randomUUID();
      await browser(alice.owner, "/connection-requests", "POST", {
        id: expiredSetupId,
        deviceName: "Laptop",
      });
      await pool.query(
        "UPDATE lux_connection_requests SET expires_at=now()-interval '1 second' WHERE id=$1",
        [expiredSetupId],
      );
      assert.equal(
        (
          await callCustomerTool(
            "lux_get_connection_requests_by_id",
            { id: expiredSetupId },
            active,
          )
        ).isError,
        true,
      );
      assert.equal(
        (
          await (
            await browser(alice.owner, `/connection-requests/${expiredSetupId}`)
          ).json()
        ).status,
        "expired",
      );
      const rows = (await pool.query("SELECT * FROM lux_agent_connections"))
        .rows;
      assert(!JSON.stringify(rows).includes(third.access_token));
      assert(third.refresh_token);
      assert(!JSON.stringify(rows).includes(third.refresh_token));
      assert.equal(
        await browser(bob.owner, `/connections/${active.id}`, "DELETE").catch(
          () => null,
        ),
        null,
      );
      assert.deepEqual(
        await (await browser(bob.owner, "/connections")).json(),
        [],
      );
      assert.equal(
        (await browser(alice.owner, `/connections/${active.id}`, "DELETE"))
          .status,
        200,
      );
      await assert.rejects(authenticateOAuth(request(third.access_token)));
      assert.equal(
        (await (await browser(alice.owner, setupPath)).json()).status,
        "disconnected",
      );
      await assert.rejects(refresh(third.refresh_token));
      const expiredConnection = await exchange(await code());
      const expiredAccess = await authenticateOAuth(
        request(expiredConnection.access_token),
      );
      await pool.query(
        "UPDATE lux_agent_connections SET expires_at=now()-interval '1 second' WHERE id=$1",
        [expiredAccess.id],
      );
      await assert.rejects(refresh(expiredConnection.refresh_token), /expired/);
      const fourth = await exchange(await code());
      await revokeOAuth({
        client_id: client.client_id,
        token: fourth.access_token,
      });
      await assert.rejects(refresh(fourth.refresh_token));
      const polling = await exchange(await code());
      await checkLastUsed(
        pool,
        "lux_agent_connections",
        (await authenticateOAuth(request(polling.access_token))).id,
        () => authenticateOAuth(request(polling.access_token)),
      );
      const fifth = await exchange(await code());
      const writer = await authenticateOAuth(request(fifth.access_token));
      const key = randomUUID();
      const args = {
        body: { origin: "https://target.example.test" },
        idempotencyKey: key,
      };
      const results = await Promise.all([
        callCustomerTool("lux_post_projects", args, writer),
        callCustomerTool("lux_post_projects", args, writer),
      ]);
      assert(
        results.every((result) => !result.isError),
        JSON.stringify(results),
      );
      assert.deepEqual(
        JSON.parse((results[0].content[0] as { text: string }).text),
        JSON.parse((results[1].content[0] as { text: string }).text),
      );
      assert.equal((await alice.list("project")).length, 1);
      assert.equal((await bob.list("project")).length, 0);
      const conflict = await callCustomerTool(
        "lux_post_projects",
        { ...args, body: { origin: "https://other.example.test" } },
        writer,
      );
      assert.equal(conflict.isError, true);
      const project = (await alice.list("project"))[0]!;
      const login = await callCustomerTool(
        "lux_put_projects_by_id_login_credentials",
        {
          id: project.id,
          body: {
            username: "test@example.test",
            password: "private-target-password",
          },
        },
        writer,
      );
      assert(!login.isError, JSON.stringify(login));
      assert(!JSON.stringify(login).includes("private-target-password"));
      const status = await callCustomerTool(
        "lux_get_projects_by_id_login_credentials",
        { id: project.id },
        writer,
      );
      assert(!status.isError, JSON.stringify(status));
      assert(!JSON.stringify(status).includes("private-target-password"));
      const otherAccess = { ...writer, owner: bob.owner };
      assert.equal(
        (
          await callCustomerTool(
            "lux_get_projects_by_id",
            { id: project.id },
            otherAccess,
          )
        ).isError,
        true,
      );
      const rawToken = await createToken(alice, {
        name: "Manual",
        scopes: ["read"],
        expiresInDays: 1,
      });
      assert.equal(
        (await authenticateCustomer(request(rawToken.token))).owner,
        alice.owner,
      );
      // Agents list connections; disconnecting one needs the owner's approval.
      const listed = await hostedAPI(
        new Request("https://lux.example.test/api/v1/connections"),
        alice.owner,
        writer,
      );
      assert.equal(listed.status, 200);
      const disconnect = await hostedAPI(
        new Request(
          `https://lux.example.test/api/v1/connections/${writer.id}`,
          {
            method: "DELETE",
          },
        ),
        alice.owner,
        writer,
      );
      assert.equal(disconnect.status, 403);
      assert.match((await disconnect.json()).approval.url, /\/approve\//);
      assert(await authenticateOAuth(request(fifth.access_token)));
      await pool.query(
        "UPDATE lux_agent_connections SET access_expires_at=now()-interval '1 second' WHERE id=$1",
        [writer.id],
      );
      await assert.rejects(authenticateOAuth(request(fifth.access_token)));
      const refreshed = await refresh(fifth.refresh_token);
      assert.equal(
        (await authenticateOAuth(request(refreshed.access_token))).owner,
        alice.owner,
      );
      const lateConsent = consentTicket(
        alice.owner,
        authorizationRequest(parameters()),
      );
      await requestAccountDeletion(alice);
      await assert.rejects(
        approveConnection(alice, lateConsent),
        /Account is deleted/,
      );
      await assert.rejects(authenticateOAuth(request(refreshed.access_token)));
      await assert.rejects(refresh(refreshed.refresh_token));
      await assert.rejects(authenticateCustomer(request(rawToken.token)));
    } finally {
      await pool.end();
    }
  },
);
