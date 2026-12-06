// Failure cases: token scopes expand a service role, tokens switch tenants,
// rotation leaves an old token active, employee deletion destroys automation,
// expiry/revocation is cached, or a revoked automation still starts paid work.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { authenticateCustomer } from "../src/customer-access.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { PostgresStore } from "../src/postgres.ts";
import { enqueueScheduled } from "../src/hosted-runs.ts";
import { revokeActorWorkspaces } from "../src/workspaces.ts";

const f = await enterpriseFixture("service-accounts");
const user = `user_owner_${randomUUID().replaceAll("-", "")}`;
const authenticate = (token: string) =>
  authenticateCustomer(
    new Request("http://localhost:3100/api/v1/state", {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
try {
  const workspace = (
    await f.call(user, "/workspaces", "POST", { name: "Automation" })
  ).data.owner;
  const other = (await f.call(user, "/workspaces", "POST", { name: "Other" }))
    .data.owner;
  const service = await f.call(
    user,
    "/workspace/service-accounts",
    "POST",
    { name: "CI", role: "operator" },
    workspace,
  );
  assert.equal(service.status, 201);
  const id = service.data.id;
  const issuanceKey = randomUUID();
  const issued = await f.call(
    user,
    `/workspace/service-accounts/${id}/tokens`,
    "POST",
    { name: "CI reader", scopes: ["read"], expiresInDays: 1 },
    workspace,
    undefined,
    { "idempotency-key": issuanceKey },
  );
  assert.equal(issued.status, 201);
  const replay = await f.call(
    user,
    `/workspace/service-accounts/${id}/tokens`,
    "POST",
    { name: "CI reader", scopes: ["read"], expiresInDays: 1 },
    workspace,
    undefined,
    { "idempotency-key": issuanceKey },
  );
  assert.equal(replay.status, 409);
  assert.equal(replay.data.id, issued.data.id);
  assert.equal(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_customer_tokens WHERE service_account_id=$1",
        [id],
      )
    ).rows[0].n,
    1,
  );
  const access = await authenticate(issued.data.token);
  assert.equal(access.owner, workspace);
  assert.equal(
    (await f.call(user, "/state", "GET", undefined, undefined, access)).status,
    200,
  );
  assert.equal(
    (await f.call(user, "/state", "GET", undefined, other, access)).status,
    403,
  );
  assert.equal(
    (
      await f.call(
        user,
        "/projects",
        "POST",
        { name: "Denied", origin: "https://example.test" },
        undefined,
        access,
        { "idempotency-key": randomUUID() },
      )
    ).status,
    403,
  );
  const mcp = await callCustomerTool("lux_get_state", {}, access);
  assert.equal(mcp.isError, false);
  const rotated = await f.call(
    user,
    `/workspace/service-accounts/${id}/tokens`,
    "POST",
    {
      name: "CI reader",
      scopes: ["read"],
      expiresInDays: 1,
      replaceTokenId: issued.data.id,
    },
    workspace,
  );
  assert.equal(rotated.status, 201);
  await assert.rejects(() => authenticate(issued.data.token));
  const renewed = await authenticate(rotated.data.token);
  const expiring = await f.call(
    user,
    `/workspace/service-accounts/${id}/tokens`,
    "POST",
    { name: "Expiring", scopes: ["read"], expiresInDays: 1 },
    workspace,
  );
  await f.pool.query(
    "UPDATE lux_customer_tokens SET expires_at=now()-interval '1 second' WHERE id=$1",
    [expiring.data.id],
  );
  await assert.rejects(() => authenticate(expiring.data.token));
  const finance = (
    await f.call(
      user,
      "/workspace/service-accounts",
      "POST",
      { name: "Finance", role: "billing" },
      workspace,
    )
  ).data;
  const financeToken = (
    await f.call(
      user,
      `/workspace/service-accounts/${finance.id}/tokens`,
      "POST",
      { name: "Finance", scopes: ["billing"], expiresInDays: 1 },
      workspace,
    )
  ).data;
  const financeAccess = await authenticate(financeToken.token);
  assert.equal(
    (await callCustomerTool("lux_get_account", {}, financeAccess)).isError,
    false,
  );
  assert.equal(
    (await callCustomerTool("lux_get_state", {}, financeAccess)).isError,
    false,
  );
  const project = (
    await f.call(
      user,
      "/projects",
      "POST",
      { name: "Scheduled app", origin: "https://example.test" },
      workspace,
    )
  ).data;
  const agent = await f.call(
    user,
    "/agents",
    "POST",
    {
      name: "Scheduled",
      projectId: project.id,
      intervalMinutes: 60,
      maxMinutes: 1,
      maxCostCents: 100,
    },
    workspace,
  );
  assert.equal(agent.status, 201);
  const store = new PostgresStore(workspace, f.pool);
  await store.update("agent", agent.data.id, { nextRunAt: Date.now() - 1 });
  const accounts = (
    await f.call(
      user,
      "/workspace/service-accounts",
      "GET",
      undefined,
      workspace,
    )
  ).data;
  const automation = accounts.accounts.find(
    (a: { purpose: string }) => a.purpose === "automation",
  );
  assert.equal(
    (
      await f.call(
        user,
        `/workspace/service-accounts/${automation.id}`,
        "DELETE",
        undefined,
        workspace,
      )
    ).status,
    200,
  );
  await enqueueScheduled(store, agent.data.id);
  assert.equal((await store.get("agent", agent.data.id)).intervalMinutes, 0);
  assert.equal((await store.list("run")).length, 0);
  await revokeActorWorkspaces(`clerk:${user}`);
  assert.equal(
    (await f.call(user, "/state", "GET", undefined, undefined, renewed)).status,
    200,
    "Service authority survives the creator leaving.",
  );
  await f.pool.query(
    "UPDATE lux_workspace_service_accounts SET revoked_at=now() WHERE owner=$1 AND id=$2",
    [workspace, id],
  );
  await assert.rejects(() => authenticate(rotated.data.token));
  console.log(
    "Service token, MCP, rotation, offboarding, and schedule revocation journey passed.",
  );
} finally {
  await f.close();
}
