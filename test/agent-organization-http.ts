import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { performanceDatabase } from "./performance-database.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { digest } from "../src/secrets.ts";
// Failures: archive during an active run; archived starts and schedules; restore
// without run permission; a retry moving twice; cross-account writes; cursors
// reused with another sort; stale paging after organization changes.
const mcp = new Client({
  name: "agent-organization-fixture",
  version: "1.0.0",
});
const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
try {
  app = await createHostedHTTPFixture();
  const owner = `clerk:user_token_journey_${randomUUID()}`;
  const store = new PostgresStore(owner, app.pool);
  const token = async (scopes: string[], tokenOwner = owner) => {
    const value = `lux_${randomBytes(32).toString("base64url")}`;
    await app!.pool.query(
      "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,'Agent organization fixture',$3,$4,now()+interval '1 hour')",
      [randomUUID(), tokenOwner, digest(value), scopes],
    );
    return value;
  };
  const full = await token(["read", "write", "run", "cleanup"]);
  const write = await token(["read", "write"]);
  const read = await token(["read"]);
  const other = await token(
    ["read", "write"],
    `clerk:user_token_other_${randomUUID()}`,
  );
  const request = (
    path: string,
    body: unknown,
    credential = full,
    key = randomUUID(),
  ) =>
    fetch(app!.origin + "/api/v1" + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credential}`,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: JSON.stringify(body),
    });
  const project = await store.insert(
    "project",
    projectSchema.parse({ origin: "https://organization.example.test" }),
  );
  const agents = [];
  for (const name of ["Alpha", "Beta", "Zulu"])
    agents.push(
      await store.insert("agent", {
        ...agentSchema.parse({
          name,
          projectId: project.id,
          intervalMinutes: name === "Zulu" ? 60 : 0,
        }),
        // Keep the custom-order fixture independent of millisecond timestamp
        // ties and the random UUID tie-breaker used by newly created agents.
        listOrder: 3 - agents.length,
        nextRunAt: name === "Zulu" ? Date.now() - 1000 : undefined,
      }),
    );
  const zulu = agents[2]!;
  const path = `/agents/${zulu.id}/organization`;
  assert.equal((await request(path, { action: "archive" }, read)).status, 403);
  assert.equal((await request(path, { action: "archive" }, other)).status, 404);
  const run = await store.insert("run", {
    agentId: zulu.id,
    snapshot: { agent: zulu, project },
    state: "paused",
    phase: "explore",
    execution: "openai_hosted",
    verifierSessionIds: [],
    actions: 0,
    deadline: Date.now() + 60000,
    cleanPasses: 0,
    discoveryVersion: 1,
  });
  assert.equal((await request(path, { action: "archive" })).status, 409);
  await store.update("run", run.id, {
    state: "stopped",
    completedAt: new Date().toISOString(),
  });
  await store.update("agent", zulu.id, {
    queuedStart: {
      requestedAt: new Date().toISOString(),
      waitingForRunId: run.id,
      waitingForAgentName: "Another checkout agent",
    },
  });
  const key = randomUUID();
  const archived = await request(path, { action: "archive" }, full, key);
  assert.equal(archived.status, 200, await archived.clone().text());
  assert.deepEqual(
    await archived.json(),
    await (await request(path, { action: "archive" }, full, key)).json(),
  );
  assert((await store.get("agent", zulu.id)).archivedAt);
  assert.equal((await store.get("agent", zulu.id)).nextRunAt, undefined);
  assert.equal((await store.get("agent", zulu.id)).queuedStart, undefined);
  assert.equal((await request(`/agents/${zulu.id}/runs`, {})).status, 409);
  const preflight = await request(`/agents/${zulu.id}/preflight`, {});
  assert.equal(preflight.status, 200);
  const readiness = await preflight.json();
  assert.equal(readiness.ready, false);
  assert(
    readiness.checks.some(
      (check: { status: string; detail: string }) =>
        check.status === "fail" && check.detail.includes("Restore"),
    ),
  );

  assert.equal((await request(path, { action: "restore" }, write)).status, 403);
  assert.equal((await request(path, { action: "restore" })).status, 200);
  assert((await store.get("agent", zulu.id)).nextRunAt! > Date.now());
  const move = { action: "move", direction: "up" };
  const moveKey = randomUUID();
  const moved = await request(
    `/agents/${agents[0]!.id}/organization`,
    move,
    full,
    moveKey,
  );
  assert.equal(moved.status, 200, await moved.clone().text());
  const search = async (body: unknown) => {
    const response = await request("/history/search", {
      kind: "agent",
      pageSize: 2,
      ...(body as object),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const ordered = await search({ agentSort: "custom", agentStatus: "active" });
  assert.deepEqual(
    ordered.items.map((item: { name: string }) => item.name),
    ["Zulu", "Alpha"],
  );
  assert.equal(ordered.items[0].canMoveUp, false);
  assert.equal(ordered.items[0].canMoveDown, true);
  assert.equal(ordered.items[1].canMoveUp, true);
  assert.equal(ordered.items[1].canMoveDown, true);
  const finalPage = await search({
    agentSort: "custom",
    agentStatus: "active",
    cursor: ordered.nextCursor,
  });
  assert.equal(finalPage.items[0].name, "Beta");
  assert.equal(finalPage.items[0].canMoveDown, false);
  const filtered = await search({
    agentSort: "custom",
    agentStatus: "active",
    search: "Alpha",
  });
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.items[0].canMoveUp, true);
  assert.equal(filtered.items[0].canMoveDown, true);
  await request(`/agents/${agents[0]!.id}/organization`, move, full, moveKey);
  assert.deepEqual(
    (await search({ agentSort: "custom", agentStatus: "active" })).items,
    ordered.items,
  );
  const named = await search({ agentSort: "name" });
  assert.deepEqual(
    named.items.map((item: { name: string }) => item.name),
    ["Alpha", "Beta"],
  );
  assert.deepEqual(
    (await search({ agentSort: "name", cursor: named.nextCursor })).items.map(
      (item: { name: string }) => item.name,
    ),
    ["Zulu"],
  );
  assert.equal(
    (
      await request("/history/search", {
        kind: "agent",
        agentSort: "custom",
        cursor: named.nextCursor,
      })
    ).status,
    400,
  );
  assert.equal((await request(path, { action: "archive" })).status, 200);
  assert.deepEqual(
    (await search({ agentStatus: "archived" })).items.map(
      (item: { name: string }) => item.name,
    ),
    ["Zulu"],
  );
  assert.equal(
    (await search({ agentStatus: "active" })).items.some(
      (item: { id: string }) => item.id === zulu.id,
    ),
    false,
  );
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(app.origin + "/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${full}` } },
    }),
  );
  const tools = await mcp.listTools();
  assert(
    tools.tools.some(
      (tool) => tool.name === "lux_post_agents_by_id_organization",
    ),
  );
  const result = await mcp.callTool({
    name: "lux_post_agents_by_id_organization",
    arguments: {
      id: agents[1]!.id,
      body: { action: "archive" },
      idempotencyKey: randomUUID(),
    },
  });
  assert(!result.isError, JSON.stringify(result));
  assert((await store.get("agent", agents[1]!.id)).archivedAt);
  await mkdir("test-results/agent-organization", { recursive: true });
  await writeFile(
    "test-results/agent-organization/http-receipt.json",
    JSON.stringify(
      {
        passed: true,
        synthetic: true,
        productionServer: true,
        command: "node test/agent-organization-http.ts",
        checks: [
          "Archive and restore enforce run and account boundaries",
          "Archived agents cannot start or schedule",
          "Idempotent organization retries",
          "Sorted, filtered, bounded PostgreSQL pagination",
          "Generated MCP tool lists and executes archive",
        ],
      },
      null,
      2,
    ),
  );
} finally {
  await mcp.close();
  await app?.close();
  await database.close();
}
