// Real hosted API and MCP -> PostgreSQL. No paid or external calls.
// Failure modes: someone who is not an operator, or an operator token without
// the observe scope, reads other accounts' runs; the list shows what an agent
// wrote, was told, or tested; a filter returns the wrong account, state, or
// time; pages repeat or skip a run when a new one starts between them; an
// unbounded caller scans the database without limit; the MCP tool drops the
// filters; the reason a run ended is missing; a run Lux could not start is
// saved as stopped and looks like one a person stopped; a reason is reworded
// where the run ends and silently drops out of the problem list.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Run } from "../src/domain.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { RUN_PROBLEM_REASONS } from "../src/run-problems.ts";

test(
  "an operator can list every account's runs without their content",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `runs_${randomUUID().replaceAll("-", "")}`;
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
    const operator = "clerk:user_platform_owner";
    const access = { id: "operator", owner: operator, scopes: ["observe"] };
    const first = `clerk:user_first_${randomUUID().slice(0, 8)}`;
    const second = `workspace:${randomUUID()}`;
    const start = async (owner: string, changes: Partial<Run>) => {
      const store = new PostgresStore(owner);
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://private-target.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          mode: "vanilla",
          task: "private-task",
        }),
      );
      return store.insert("run", {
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
        vanillaResult: "private-result",
        ...changes,
      });
    };
    const failed = await start(first, {
      state: "failed",
      stopReason: "Invalid agent report",
      error: "The agent report could not be saved: coverage: Required",
      completedAt: new Date().toISOString(),
    });
    const blocked = await start(second, {
      state: "blocked",
      stopReason: "Testing blocked",
      error: "private-blocker",
      blockers: ["private-blocker"],
    });
    const neverStarted = await start(second, {
      state: "stopped",
      stopReason: "Hosted agent setup failed",
      error: "Claude could not start the hosted agent.",
    });
    const stopped = await start(first, {
      state: "stopped",
      stopReason: "Stopped by user",
      error: "private-stop",
    });
    const completed = await start(first, {});
    await pool.query(
      `INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,model,state,estimated_usd_micros)
       VALUES($1,$2,'s','t','explore','gpt-test','estimated',1250000)`,
      [first, failed.id],
    );

    const endings = (
      await Promise.all(
        ["vanilla", "dispatch", "worker-api"].map((file) =>
          readFile(`src/${file}.ts`, "utf8"),
        ),
      )
    ).join();
    for (const reason of RUN_PROBLEM_REASONS)
      assert(endings.includes(`"${reason}"`), `No run ends with: ${reason}`);

    const list = async (query = "", as = access) => {
      const response = await hostedAPI(
        new Request(
          `https://lux.example.test/api/v1/operator/runs${query && `?${query}`}`,
        ),
        as.owner,
        as,
        new PostgresStore(as.owner),
      ).catch(failure);
      return { status: response.status, body: await response.json() };
    };
    const ids = (page: { body: { runs: { id: string }[] } }) =>
      page.body.runs.map((run) => run.id);

    for (const denied of [
      { ...access, owner: first },
      { ...access, scopes: ["read"] },
    ])
      assert.equal((await list("", denied)).status, 403);

    const all = await list();
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.deepEqual(ids(all), [
      completed.id,
      stopped.id,
      neverStarted.id,
      blocked.id,
      failed.id,
    ]);
    assert.doesNotMatch(JSON.stringify(all.body), /private-/);
    const row = all.body.runs[4];
    assert.equal(row.owner, first);
    assert.equal(row.state, "failed");
    assert.equal(row.reason, "Invalid agent report");
    assert.equal(
      row.failure,
      "The agent report could not be saved: coverage: Required",
    );
    assert.equal(row.agentId, failed.agentId);
    assert.equal(row.model, "gpt-test");
    assert.equal(row.actions, 3);
    assert.equal(row.estimatedUsdMicros, 1250000);
    assert.equal(row.problem, true);
    assert.equal(all.body.runs[1].problem, false);
    assert.equal(all.body.runs[2].problem, true);
    assert.equal(
      all.body.runs[2].failure,
      "Claude could not start the hosted agent.",
    );
    assert.equal(all.body.runs[3].reason, "Testing blocked");
    assert.equal(all.body.runs[3].problem, false);
    assert.equal(all.body.runs[3].failure, null);
    assert.deepEqual(all.body.reasons, [
      {
        state: "blocked",
        reason: "Testing blocked",
        problem: false,
        runs: 1,
        accounts: 1,
      },
      {
        state: "failed",
        reason: "Invalid agent report",
        problem: true,
        runs: 1,
        accounts: 1,
      },
      {
        state: "stopped",
        reason: "Hosted agent setup failed",
        problem: true,
        runs: 1,
        accounts: 1,
      },
    ]);
    assert.deepEqual(ids(await list("problems=true")), [
      neverStarted.id,
      failed.id,
    ]);

    assert.deepEqual(ids(await list("state=failed")), [failed.id]);
    assert.deepEqual(ids(await list(`owner=${encodeURIComponent(second)}`)), [
      neverStarted.id,
      blocked.id,
    ]);
    assert.deepEqual(
      ids(await list(`since=${new Date(Date.now() + 60000).toISOString()}`)),
      [],
    );
    assert.equal((await list("state=unknown")).status, 400);

    // A run that starts between pages must not shift the next page.
    const page = await list("limit=4");
    assert.deepEqual(ids(page), [
      completed.id,
      stopped.id,
      neverStarted.id,
      blocked.id,
    ]);
    const later = await start(second, {});
    const next = await list(`limit=2&cursor=${page.body.nextCursor}`);
    assert.deepEqual(ids(next), [failed.id]);
    assert.equal(next.body.nextCursor, null);

    const tool = await callCustomerTool(
      "lux_get_operator_runs",
      { query: { state: "completed", limit: 1 } },
      access,
    );
    const result = JSON.parse((tool.content[0] as { text: string }).text);
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.deepEqual(ids({ body: result.result }), [later.id]);

    let limited = 0;
    for (let index = 0; index < 40 && !limited; index++)
      if ((await list()).status === 429) limited = index;
    assert(limited > 0, "The list has a request limit.");

    await mkdir("test-results/observability", { recursive: true });
    await writeFile(
      "test-results/observability/operator-runs.json",
      JSON.stringify(
        { command: "node --test test/operator-runs.test.ts", list: all.body },
        null,
        2,
      ),
    );
  },
);
