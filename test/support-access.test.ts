// Real hosted API/MCP -> approval -> PostgreSQL. No external calls.
// Failure modes: support reads a run its owner never shared, or another run of
// the same owner, or evidence of another run; an agent shares a run without the
// owner's approval; access outlives its end time or an early end; a read leaves
// no trace, or its trace is hidden from the owner; support changes the run; a
// customer, or a token without observe, uses the support path; a company
// viewer shares a run or its audit log misses a read; account deletion leaves
// access behind.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { requestAccountDeletion } from "../src/account-openai.ts";
import { decideActionApproval } from "../src/action-approvals.ts";
import type { CustomerAccess } from "../src/customer-access.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { failure, hostedAPI } from "../src/hosted-api.ts";
import { database, PostgresStore } from "../src/postgres.ts";

test(
  "support reads only a run its owner shared, and the owner sees each read",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `support_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_OPERATOR_USER_IDS: "user_platform_owner",
      APP_ORIGIN: "https://lux.example.test",
    });
    const pool = database();
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);
    const start = async (owner: string) => {
      const store = new PostgresStore(owner);
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://shop.example.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          mode: "vanilla",
          task: "Check the checkout page",
        }),
      );
      const run = await store.insert("run", {
        agentId: agent.id,
        snapshot: { project, agent },
        state: "completed",
        phase: "explore",
        actions: 3,
        model: "gpt-test",
        source: "api",
        verifierSessionIds: [],
        deadline: Date.now() + 600000,
        cleanPasses: 0,
        discoveryVersion: 1,
        vanillaResult: "The checkout page works.",
      });
      // Saved without storage, as evidence from before stored bodies is.
      const evidence = { id: randomUUID() };
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'evidence',$2,$3)",
        [
          owner,
          evidence.id,
          {
            id: evidence.id,
            runId: run.id,
            createdAt: new Date().toISOString(),
            phase: "explore",
            kind: "browser",
            contextId: "session",
            action: { action: "Open checkout" },
            observation: { body: "https://shop.example.test/checkout" },
          },
        ],
      );
      return { run, evidence };
    };
    const token = (owner: string, scopes: string[]): CustomerAccess => ({
      id: `support-test-${owner}`,
      owner,
      scopes,
    });
    const customer = token("clerk:user_customer", ["read", "write"]);
    const operator = token("clerk:user_platform_owner", ["read", "observe"]);
    const call = async (
      as: CustomerAccess,
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const response = await hostedAPI(
        new Request(`https://lux.example.test/api/v1${path}`, {
          method,
          headers: { "Content-Type": "application/json", ...headers },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        as.owner,
        as,
        new PostgresStore(as.owner),
      ).catch(failure);
      return { status: response.status, body: await response.json() };
    };
    const { run, evidence } = await start(customer.owner);
    const other = await start(customer.owner);
    const share = `/runs/${run.id}/support-access`;
    const shared = `/operator/shared-runs/${run.id}`;

    // Nothing is shared until the owner approves.
    assert.equal((await call(operator, "GET", shared)).status, 403);
    assert.equal((await call(customer, "GET", share)).body.state, "off");
    const asked = await call(customer, "POST", share, { hours: 2 });
    assert.equal(asked.status, 403);
    assert.equal(asked.body.approval.action, "support.access");
    assert.equal((await call(operator, "GET", shared)).status, 403);
    await decideActionApproval(
      new PostgresStore(customer.owner),
      asked.body.approval.id,
      { decision: "approve", duration: "once" },
      undefined,
    );
    const allowed = await call(customer, "POST", share, { hours: 2 });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.state, "on");
    const lasts = Date.parse(allowed.body.expiresAt) - Date.now();
    assert(lasts > 119 * 60000 && lasts <= 120 * 60000);

    // Support finds the run and reads it, through the API and MCP.
    const listed = await call(operator, "GET", "/operator/shared-runs");
    assert.deepEqual(
      listed.body.runs.map((item: { runId: string }) => item.runId),
      [run.id],
    );
    const read = await call(operator, "GET", shared);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.match(JSON.stringify(read.body), /The checkout page works/);
    for (const view of ["diagnostics", "logs", "trace", "files"])
      assert.equal(
        (await call(operator, "GET", `${shared}?view=${view}`)).status,
        200,
        view,
      );
    const mcp = await callCustomerTool(
      "lux_get_operator_shared_runs_by_id",
      { id: run.id, query: { view: "evidence", evidenceId: evidence.id } },
      operator,
      undefined,
      (request, account, access) => hostedAPI(request, account, access),
    );
    assert.equal(mcp.isError, false, JSON.stringify(mcp));
    assert.match(JSON.stringify(mcp), /shop\.example\.test\/checkout/);

    // Only that run, only for operators, and never a change.
    for (const [as, method, path, status] of [
      [operator, "GET", `/operator/shared-runs/${other.run.id}`, 403],
      [
        operator,
        "GET",
        `${shared}?view=evidence&evidenceId=${other.evidence.id}`,
        404,
      ],
      [operator, "GET", `${shared}?view=evidence`, 400],
      [operator, "GET", `/runs/${run.id}`, 404],
      [customer, "GET", shared, 403],
      [token(operator.owner, ["read"]), "GET", shared, 403],
    ] as const)
      assert.equal((await call(as, method, path)).status, status, path);

    const seen = await call(customer, "GET", share);
    assert.deepEqual(
      seen.body.reads.map((item: { view: string }) => item.view),
      ["evidence", "files", "trace", "logs", "diagnostics", "run"],
    );
    assert(!JSON.stringify(seen.body).includes("user_platform_owner"));

    // Access ends when its owner ends it, and when its time passes.
    const ended = await call(customer, "DELETE", share);
    assert.equal(ended.body.state, "ended");
    assert.equal((await call(operator, "GET", shared)).status, 403);
    await pool.query(
      "UPDATE lux_support_access SET revoked_at=NULL,expires_at=now()-interval '1 second' WHERE run_id=$1",
      [run.id],
    );
    assert.equal((await call(operator, "GET", shared)).status, 403);
    assert.deepEqual(
      (await call(operator, "GET", "/operator/shared-runs")).body.runs,
      [],
    );
    assert.equal((await call(customer, "GET", share)).body.state, "ended");

    // A company: an administrator decides, and its audit log shows the read.
    const company = `workspace:${randomUUID()}`;
    await pool.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Shop',$2)",
      [company, customer.owner],
    );
    for (const [actor, role] of [
      [customer.owner, "admin"],
      ["clerk:user_viewer", "viewer"],
    ])
      await pool.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,$4)",
        [randomUUID(), company, actor, role],
      );
    const work = await start(company);
    const inCompany = { "X-Lux-Workspace": company };
    const workShare = `/runs/${work.run.id}/support-access`;
    const refused = await call(
      token("clerk:user_viewer", ["read", "write", "admin"]),
      "POST",
      workShare,
      {},
      inCompany,
    );
    assert.equal(refused.status, 403);
    assert.equal(refused.body.approval, undefined);
    await pool.query(
      "INSERT INTO lux_support_access(owner,run_id,granted_by,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [company, work.run.id, customer.owner],
    );
    assert.equal(
      (await call(operator, "GET", `/operator/shared-runs/${work.run.id}`))
        .status,
      200,
    );
    const audit = await pool.query(
      "SELECT actor,action,resource_id FROM lux_workspace_audit WHERE owner=$1 AND outcome='succeeded'",
      [company],
    );
    assert.deepEqual(audit.rows, [
      {
        actor: "lux-support",
        action: "Lux support read: run",
        resource_id: work.run.id,
      },
    ]);

    // Deleting the account ends any access at once.
    await pool.query(
      "UPDATE lux_support_access SET expires_at=now()+interval '1 hour' WHERE run_id=$1",
      [run.id],
    );
    await requestAccountDeletion(new PostgresStore(customer.owner));
    assert.equal((await call(operator, "GET", shared)).status, 403);

    await mkdir("test-results/observability", { recursive: true });
    await writeFile(
      "test-results/observability/support-access.json",
      JSON.stringify(
        {
          command: "node --test test/support-access.test.ts",
          approval: asked.body.approval.title,
          ownerSees: seen.body,
          companyAudit: audit.rows,
        },
        null,
        2,
      ),
    );
  },
);
