// Failure cases: token scopes expand a service role, tokens switch tenants,
// rotation leaves an old token active, employee deletion destroys automation,
// expiry/revocation is cached, or a revoked automation still starts paid work.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { enqueueAutomaticVerification } from "../src/verification-dispatch.ts";
import { seal } from "../src/secrets.ts";
import { authenticateCustomer } from "../src/customer-access.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { PostgresStore } from "../src/postgres.ts";
import { enqueueScheduled } from "../src/hosted-runs.ts";
import { workspaceAutomationAccess } from "../src/service-accounts.ts";
import { revokeActorWorkspaces } from "../src/workspaces.ts";

const f = await enterpriseFixture("service-accounts");
const storage = await enterpriseStorage();
Object.assign(process.env, {
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_offline",
  CLERK_WEBHOOK_SIGNING_SECRET: "offline",
});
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
  const member = `user_member_${randomUUID().replaceAll("-", "")}`;
  const admin = (path: string, method: string, body?: unknown) =>
    f.call(user, path, method, body, workspace);
  const asMember = (path: string, method: string, body: unknown) =>
    f.call(member, path, method, body, workspace);
  const invite = await admin("/workspace/invitations", "POST", {
    email: `${member}@example.test`,
    role: "operator",
  });
  assert.equal(invite.status, 201);
  const joined = await f.call(member, "/workspace/invitations/accept", "POST", {
    token: invite.data.token,
  });
  assert.equal(joined.status, 200);

  // Default automation needs no extra grant. Naming a service account does.
  const settings = {
    projectId: project.id,
    intervalMinutes: 60,
    maxMinutes: 1,
    maxCostCents: 100,
  };
  const named = { ...settings, automationId: id };
  const ordinary = await asMember("/agents", "POST", settings);
  assert.equal(ordinary.status, 201);
  assert.ok(await workspaceAutomationAccess(store, ordinary.data));
  const selected = await admin("/agents", "POST", named);
  assert.equal(selected.status, 201);
  const path = `/agents/${selected.data.id}`;
  const saved = () => store.get("agent", selected.data.id);
  const identity = async (agentId: string) =>
    (await workspaceAutomationAccess(store, await store.get("agent", agentId)))
      ?.serviceAccountId;
  assert.equal(await identity(selected.data.id), id);
  const foreign = await f.call(
    user,
    "/workspace/service-accounts",
    "POST",
    { name: "Other" },
    other,
  );
  assert.equal(foreign.status, 201);
  for (const automationId of [finance.id, foreign.data.id])
    assert.equal(
      (await admin("/agents", "POST", { ...named, automationId })).status,
      403,
    );

  for (const [route, method, body] of [
    ["/agents", "POST", named],
    [`/agents/${ordinary.data.id}`, "PATCH", { automationId: id }],
    [
      "/setup",
      "POST",
      {
        project: { origin: "https://other.example.test" },
        agent: { automationId: id },
      },
    ],
    [path, "PATCH", { task: "Check the search page." }],
    [path, "PATCH", { intervalMinutes: 30 }],
    [path, "PATCH", { model: "gpt-6-luna" }],
    [path, "PUT", { ...settings, intervalMinutes: 30 }],
    [`${path}/copy`, "POST", {}],
    [`${path}/organization`, "POST", { action: "archive" }],
    [`${path}/verification-defaults`, "PUT", { maxMinutes: 2 }],
    [`/projects/${project.id}`, "PATCH", { notes: "Use another page." }],
    [
      "/deployments/github/rules",
      "POST",
      {
        agentId: selected.data.id,
        installationId: 1,
        repositoryId: 2,
        repositoryName: "example/site",
      },
    ],
  ] as const)
    assert.equal(
      (await asMember(route, method, body)).status,
      403,
      `${method} ${route}`,
    );
  // The answer also has advice about its low limits. That isn't saved.
  const { settingsAdvice, ...created } = selected.data;
  assert.ok(settingsAdvice);
  assert.deepEqual(await saved(), created);
  assert.equal((await store.list("project")).length, 1);
  assert.equal((await store.list("agent")).length, 3);
  assert.equal(
    (await admin(path, "PATCH", { intervalMinutes: 30 })).status,
    200,
  );
  const organize = `${path}/organization`;
  assert.equal(
    (await admin(organize, "POST", { action: "archive" })).status,
    200,
  );
  assert.equal(
    (await asMember(organize, "POST", { action: "restore" })).status,
    403,
  );
  assert.equal(
    (await admin(organize, "POST", { action: "restore" })).status,
    200,
  );

  // A token delegates one identity. Revoking just that token leaves the
  // account available to other agents that use it.
  const issue = async (account: string, scopes: string[]) => {
    const issued = await admin(
      `/workspace/service-accounts/${account}/tokens`,
      "POST",
      { name: "Scheduler", scopes, expiresInDays: 1 },
    );
    assert.equal(issued.status, 201);
    return authenticate(issued.data.token);
  };
  const another = await admin("/workspace/service-accounts", "POST", {
    name: "Separate",
    role: "admin",
  });
  assert.equal(another.status, 201);
  const restricted = await issue(another.data.id, ["write", "run"]);
  assert.equal(
    (await f.call(user, "/agents", "POST", named, workspace, restricted))
      .status,
    403,
  );
  const delegated = await issue(id, ["write", "run"]);
  const renamed = await f.call(
    user,
    path,
    "PATCH",
    { name: "New name" },
    workspace,
    delegated,
  );
  assert.equal(renamed.status, 200);
  assert.equal((await saved()).name, "New name");
  // A workload edit in the same request must still replace the grant.
  const edited = await admin("/agents", "POST", named);
  assert.equal(edited.status, 201);
  assert.equal(
    (
      await f.call(
        user,
        `/agents/${edited.data.id}`,
        "PATCH",
        { name: "Changed", task: "Check the search results." },
        workspace,
        delegated,
      )
    ).status,
    200,
  );
  const authorized = await f.call(
    user,
    "/agents",
    "POST",
    named,
    workspace,
    delegated,
  );
  assert.equal(authorized.status, 201);
  assert.equal(await identity(authorized.data.id), id);
  assert.equal((await admin(`/tokens/${delegated.id}`, "DELETE")).status, 200);
  const expectStopped = async (agentId: string) => {
    await store.update("agent", agentId, { nextRunAt: Date.now() - 1 });
    await assert.rejects(() => identity(agentId), { status: 403 });
    await enqueueScheduled(store, agentId);
    const stopped = await store.get("agent", agentId);
    assert.equal(stopped.intervalMinutes, 0);
    assert.match(
      stopped.scheduleDisabledReason!,
      /administrator.*save.*schedule/i,
    );
    assert.equal((await store.list("run")).length, 0);
  };
  await expectStopped(authorized.data.id);
  await expectStopped(edited.data.id);
  assert.equal(await identity(selected.data.id), id);

  // An existing selection without a grant must be saved again. Demoting the
  // administrator who saves it ends that grant too.
  await store.update("agent", ordinary.data.id, { automationId: id });
  await expectStopped(ordinary.data.id);
  const memberId = (
    await store.query(
      "SELECT id FROM lux_workspace_members WHERE owner=$1 AND actor=$2",
      [workspace, `clerk:${member}`],
    )
  ).rows[0].id;
  const setRole = async (role: string) =>
    assert.equal(
      (await admin(`/workspace/members/${memberId}`, "PATCH", { role })).status,
      200,
    );
  await setRole("admin");
  const reauthorized = await asMember(`/agents/${ordinary.data.id}`, "PATCH", {
    intervalMinutes: 60,
  });
  assert.equal(reauthorized.status, 200);
  assert.equal(await identity(ordinary.data.id), id);
  await setRole("operator");
  await expectStopped(ordinary.data.id);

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
  // A finding belongs to the original run. A new check uses the agent's
  // current authority, even if the first service account still exists.
  assert.equal(
    (await admin(path, "PATCH", { automationId: another.data.id })).status,
    200,
  );
  const original = await saved();
  const source = await store.insert("run", {
    agentId: original.id,
    snapshot: { project, agent: original },
    execution: "openai_hosted",
    state: "completed",
    phase: "verify",
    actions: 1,
    deadline: Date.now(),
    cleanPasses: 0,
    discoveryVersion: 0,
    verifierSessionIds: [],
  });
  const finding = await store.insert("finding", {
    runId: source.id,
    projectId: project.id,
    status: "confirmed",
    severity: "medium",
    title: "Search returns no matches",
    expected: "Results appear",
    actual: "Nothing appears",
    basis: "A matching item exists",
    surface: "/",
    steps: "Search for a known item",
    impact: "Customers cannot find items",
    suggestedFix: "Include matches in results",
    evidenceIds: [randomUUID()],
    fingerprint: "a".repeat(64),
  });
  assert.equal((await admin(path, "PATCH", { automationId: id })).status, 200);
  await store.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [workspace, seal("offline", `${workspace}:openai`)],
  );
  assert.equal(await enqueueAutomaticVerification(store), 1);
  const [check] = await store.active();
  assert.equal(check?.nativeCheck?.findingId, finding.id);
  assert.equal(check?.startedBy, `service:${id}`);
  assert.equal(check?.snapshot.agent.automationId, id);
  assert.equal(
    (await store.get("run", source.id)).snapshot.agent.automationId,
    another.data.id,
  );
  assert.equal(
    (await admin(`/workspace/service-accounts/${another.data.id}`, "DELETE"))
      .status,
    200,
  );
  const regression = await admin(
    `/findings/${finding.id}/regression`,
    "POST",
    {},
  );
  assert.equal(regression.status, 201);
  assert.equal(regression.data.nativeRegression.findingId, finding.id);
  assert.equal(regression.data.automationId, undefined);
  assert.equal(regression.data.intervalMinutes, 0);
  assert.equal(regression.data.nextRunAt, undefined);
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
  await storage.close();
  await f.close();
}
