import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { PostgresStore } from "../src/postgres.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { requestAccountDeletion } from "../src/account-openai.ts";
import { digest, seal } from "../src/secrets.ts";

const operatorUserId = `user_token_journey_${randomUUID()}`;
const otherUserId = `user_token_other_${randomUUID()}`;
const app = await createHostedHTTPFixture({
  LUX_OPERATOR_USER_IDS: operatorUserId,
});
try {
  const actor = new PostgresStore(`clerk:${operatorUserId}`, app.pool);
  async function token(owner: string, scopes: string[]) {
    const value = `lux_${randomBytes(32).toString("base64url")}`;
    await app.pool.query(
      "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,'Recovery HTTP fixture',$3,$4,now()+interval '1 hour')",
      [randomUUID(), owner, digest(value), scopes],
    );
    return value;
  }
  const userId = `user_deleted_${randomUUID()}`,
    store = new PostgresStore(`clerk:${userId}`, app.pool);
  const project = await store.insert(
    "project",
    projectSchema.parse({ origin: "https://target.example.test" }),
  );
  const agent = await store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
  );
  const run = await store.insert("run", {
    execution: "openai_hosted",
    agentId: agent.id,
    snapshot: { project, agent },
    state: "stopped",
    phase: "explore",
    verifierSessionIds: [],
    actions: 0,
    deadline: Date.now(),
    cleanPasses: 0,
    discoveryVersion: 1,
    uncertainWrite: true,
  });
  const resource = await store.insert("resource", {
    runId: run.id,
    label: "Independent cleanup fixture",
    method: "DELETE",
    url: "/fixture",
    verifyUrl: "/fixture",
    absentStatus: 404,
    identity: "explorer",
    contextId: "http-fixture",
    phase: "explore",
    state: "pending",
  });
  await store.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [store.owner, seal("sk-test-only", `${store.owner}:openai`)],
  );
  await requestAccountDeletion(store);
  const body = {
    userId,
    runId: run.id,
    resourceIds: [resource.id],
    resolveUncertainWrite: true,
    confirmation:
      "Operator independently confirmed the fixture resource is absent.",
  };
  const path = app.origin + "/api/v1/operator/cleanup/acknowledge";
  const key = randomUUID();
  async function acknowledge(
    credential: string,
    receipt: string | null = key,
    payload: unknown = body,
  ) {
    return fetch(path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credential}`,
        "content-type": "application/json",
        ...(receipt ? { "idempotency-key": receipt } : {}),
      },
      body: JSON.stringify(payload),
    });
  }
  const valid = await token(actor.owner, ["read", "observe", "cleanup"]);
  assert.equal((await acknowledge(valid, null)).status, 400);
  assert.equal(
    (await acknowledge(await token(actor.owner, ["observe"]))).status,
    403,
  );
  assert.equal(
    (await acknowledge(await token(actor.owner, ["cleanup"]))).status,
    403,
  );
  assert.equal(
    (
      await acknowledge(
        await token(`clerk:${otherUserId}`, ["observe", "cleanup"]),
      )
    ).status,
    403,
  );
  assert.equal((await store.get("resource", resource.id)).state, "pending");
  const response = await acknowledge(valid);
  assert.equal(response.status, 200, await response.clone().text());
  const first = await response.json();
  assert.equal(first.cleanupComplete, true);
  assert.equal(first.cleanupAccessRetained, false);
  const retry = await acknowledge(valid);
  assert.equal(retry.status, 200);
  assert.equal(retry.headers.get("Idempotency-Replayed"), "true");
  assert.deepEqual(await retry.json(), first);
  assert.equal(
    (await acknowledge(await token(actor.owner, ["cleanup"]))).status,
    403,
    "A replay still requires observe permission",
  );
  assert.equal(
    (
      await acknowledge(valid, key, {
        ...body,
        confirmation: body.confirmation + " Changed.",
      })
    ).status,
    409,
  );
  const events = await store.forRun("event", run.id);
  assert.equal(
    events.filter((event) => event.message.includes("Operator acknowledged"))
      .length,
    1,
  );
  const guide = await (
    await fetch(app.origin + "/api/v1", {
      headers: { authorization: `Bearer ${valid}` },
    })
  ).json();
  assert(JSON.stringify(guide).includes("/operator/cleanup/acknowledge"));
  // MCP uses this same published operation and strict shared input schema.
  const mcp = await fetch(app.origin + "/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${valid}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }),
  });
  assert.equal(mcp.status, 200);
  assert((await mcp.text()).includes("acknowledge"));
  for (const credential of [
    await token(actor.owner, ["cleanup"]),
    await token(`clerk:${otherUserId}`, ["read", "observe", "cleanup"]),
  ]) {
    const deniedTools = await fetch(app.origin + "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${credential}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
        params: {},
      }),
    });
    assert.equal(deniedTools.status, 200);
    assert.equal(
      (await deniedTools.text()).includes(
        "lux_post_operator_cleanup_acknowledge",
      ),
      false,
    );
  }
  const invoked = await fetch(app.origin + "/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${valid}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "lux_post_operator_cleanup_acknowledge",
        arguments: { body, idempotencyKey: randomUUID() },
      },
    }),
  });
  assert.equal(invoked.status, 200);
  const invocation = await invoked.json();
  assert.notEqual(invocation.result.isError, true);
  const payload = JSON.parse(invocation.result.content[0].text);
  assert.equal(payload.status, 200);
  assert.deepEqual(payload.result, first);
  const cli = await promisify(execFile)(
    process.execPath,
    [
      "scripts/lux.mjs",
      "POST",
      "/operator/cleanup/acknowledge",
      "--data",
      JSON.stringify(body),
      "--idempotency-key",
      randomUUID(),
    ],
    {
      env: { ...process.env, LUX_URL: app.origin, LUX_API_TOKEN: valid },
      timeout: 10000,
    },
  );
  assert.deepEqual(JSON.parse(cli.stdout), first);
  assert.equal(
    (await store.forRun("event", run.id)).filter((event) =>
      event.message.includes("Operator acknowledged"),
    ).length,
    1,
  );
  await mkdir("test-results/queue/readiness/f08-recovery", { recursive: true });
  await writeFile(
    "test-results/queue/readiness/f08-recovery/http.json",
    JSON.stringify(
      {
        passed: true,
        runId: run.id,
        resourceId: resource.id,
        scope:
          "Production Next HTTP, actual token authentication, PostgreSQL, shared REST/MCP operation and actual CLI subprocess; target absence attested by fixture operator, independently exercised in companion target test",
        permissions: true,
        idempotency: true,
        credentialsErased: true,
      },
      null,
      2,
    ),
  );
} finally {
  await app.close();
}
