// Real hosted API/MCP -> PostgreSQL. No external calls.
// Failure modes: a customer stuck during setup is invisible; the reported step
// is wrong; a rejected key looks like a working one; a deleted account or its
// secrets appear; project or agent content leaks; a customer or a token without
// observe reads the list; the operator cannot filter to who needs help.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { failure, hostedAPI } from "../src/hosted-api.ts";
import { database, PostgresStore } from "../src/postgres.ts";

test(
  "operators see which step each account has reached",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `accounts_${randomUUID().replaceAll("-", "")}`;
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
    const connect = (owner: string) =>
      pool.query(
        `INSERT INTO lux_agent_connections(id,owner,name,client_hash,redirect_uri,resource,scopes,consent_hash,code_used,challenge,code_expires_at,expires_at,last_used_at)
         VALUES($1,$2,'private-agent-name','c','http://127.0.0.1','r','{read}',$3,true,'c',now(),now()+interval '1 day',now())`,
        [randomUUID(), owner, randomUUID()],
      );
    const saveKey = (owner: string, validated = true) =>
      pool.query(
        "INSERT INTO lux_provider_keys(owner,provider,value,validated) VALUES($1,'anthropic','private-key',$2)",
        [owner, validated],
      );
    const addProject = (owner: string) =>
      new PostgresStore(owner).insert(
        "project",
        projectSchema.parse({ origin: "https://private-target.test" }),
      );
    const run = async (owner: string, changes: object) => {
      const store = new PostgresStore(owner);
      const project = await addProject(owner);
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id, task: "private-task" }),
      );
      await store.insert("run", {
        agentId: agent.id,
        snapshot: { project, agent },
        phase: "explore",
        actions: 1,
        verifierSessionIds: [],
        deadline: Date.now() + 600000,
        cleanPasses: 0,
        discoveryVersion: 1,
        ...changes,
      } as never);
    };
    const people = {
      connected: "clerk:user_connected",
      rejected: "clerk:user_rejected",
      keyed: "clerk:user_keyed",
      ready: "clerk:user_ready",
      failing: "clerk:user_failing",
      active: `workspace:${randomUUID()}`,
      deleted: "clerk:user_deleted",
    };
    for (const owner of Object.values(people)) await connect(owner);
    await saveKey(people.rejected, false);
    for (const owner of [
      people.keyed,
      people.ready,
      people.failing,
      people.active,
    ])
      await saveKey(owner);
    await addProject(people.ready);
    await run(people.failing, {
      state: "stopped",
      stopReason: "Hosted agent setup failed",
    });
    await run(people.active, { state: "completed" });
    await pool.query(
      "INSERT INTO lux_openai_keys(owner,deleted_at) VALUES($1,now())",
      [people.deleted],
    );

    const access = {
      id: "operator",
      owner: "clerk:user_platform_owner",
      scopes: ["observe"],
    };
    const list = async (query = "", as = access) => {
      const response = await hostedAPI(
        new Request(
          `https://lux.example.test/api/v1/operator/accounts${query && `?${query}`}`,
        ),
        as.owner,
        as,
        new PostgresStore(as.owner),
      ).catch(failure);
      return { status: response.status, body: await response.json() };
    };
    for (const denied of [
      { ...access, owner: people.active },
      { ...access, scopes: ["read"] },
    ])
      assert.equal((await list("", denied)).status, 403);

    const all = await list();
    assert.equal(all.status, 200, JSON.stringify(all.body));
    const steps = Object.fromEntries(
      all.body.accounts.map((item: { owner: string; step: string }) => [
        item.owner,
        item.step,
      ]),
    );
    assert.deepEqual(steps, {
      [people.connected]: "needs_provider_key",
      [people.rejected]: "provider_key_rejected",
      [people.keyed]: "needs_project",
      [people.ready]: "needs_run",
      [people.failing]: "no_completed_run",
      [people.active]: "active",
    });
    const failing = all.body.accounts.find(
      (item: { owner: string }) => item.owner === people.failing,
    );
    assert.equal(failing.runs, 1);
    assert.equal(failing.problemRuns, 1);
    assert.equal(failing.lastRun.reason, "Hosted agent setup failed");
    assert.deepEqual(failing.providers, ["anthropic"]);
    assert.doesNotMatch(JSON.stringify(all.body), /private-/);

    const stuck = await list("step=no_completed_run");
    assert.deepEqual(
      stuck.body.accounts.map((item: { owner: string }) => item.owner),
      [people.failing],
    );
    const mcp = await callCustomerTool(
      "lux_get_operator_accounts",
      { query: { step: "active" } },
      access,
      undefined,
      (request, account, token) => hostedAPI(request, account, token),
    );
    assert.equal(mcp.isError, false, JSON.stringify(mcp));
    assert.match(JSON.stringify(mcp), /workspace:/);
    await mkdir("test-results/observability", { recursive: true });
    await writeFile(
      "test-results/observability/operator-accounts.json",
      JSON.stringify(
        {
          command: "node --test test/operator-accounts.test.ts",
          accounts: all.body.accounts,
        },
        null,
        2,
      ),
    );
  },
);
