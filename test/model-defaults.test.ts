// Failures: changing the model erases launch budgets; concurrent partial updates
// lose fields; reset removes unrelated defaults; unknown IDs enter storage;
// read-only tokens mutate preferences; API and MCP expose different catalogs.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore, database } from "../src/postgres.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { customerRequest } from "../src/customer-requests.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { MODEL_IDS } from "../src/models.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";

test(
  "partial model defaults agree across REST, MCP and PostgreSQL",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const previousOrigin = process.env.APP_ORIGIN;
    const previousDatabase = process.env.DATABASE_URL;
    process.env.APP_ORIGIN = "https://lux.test";
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url });
    const schema = `model_commands_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    const pool = new Pool({ connectionString: isolated.toString() });
    try {
      await migrate(pool);
      const owner = `clerk:model_commands_${randomUUID()}`;
      const store = new PostgresStore(owner, pool);
      const access = {
        owner,
        id: "synthetic-model-commands",
        scopes: ["read", "write"],
      };
      const request = async (
        method: string,
        path: string,
        body?: unknown,
        scopes = access.scopes,
      ) => {
        const r = new Request(`https://lux.test/api/v1${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            "idempotency-key": randomUUID(),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        try {
          return await customerRequest(
            r,
            { ...access, scopes },
            (q) => hostedAPI(q, owner, { ...access, scopes }, store),
            store,
          );
        } catch (error) {
          return failure(error);
        }
      };
      assert.equal(
        (
          await request("PUT", "/account/launch-defaults", {
            model: "gpt-6-luna",
            execution: "openai_hosted",
            maxMinutes: 7,
            maxCostCents: 25,
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await request("PATCH", "/account/launch-defaults", {
            model: "claude-sonnet-5-5",
          })
        ).status,
        200,
      );
      assert.deepEqual(
        await (await request("GET", "/account/launch-defaults")).json(),
        {
          model: "claude-sonnet-5-5",
          execution: "openai_hosted",
          maxMinutes: 7,
          maxCostCents: 25,
        },
      );
      const concurrent = await Promise.all([
        request("PATCH", "/account/launch-defaults", {
          model: "gemini-4-hydrogen",
        }),
        request("PATCH", "/account/launch-defaults", { maxMinutes: 9 }),
      ]);
      assert(concurrent.every((r) => r.status === 200));
      assert.deepEqual(
        await (await request("GET", "/account/launch-defaults")).json(),
        {
          model: "gemini-4-hydrogen",
          execution: "openai_hosted",
          maxMinutes: 9,
          maxCostCents: 25,
        },
      );
      assert.equal(
        (
          await request("PATCH", "/account/launch-defaults", {
            model: "anything",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await request(
            "PATCH",
            "/account/launch-defaults",
            { model: "gpt-6-luna" },
            ["read"],
          )
        ).status,
        403,
      );
      const execute = (
        q: Request,
        _owner: string,
        allowed: typeof access,
        shared = store,
      ) => hostedAPI(q, owner, allowed, shared);
      const reset = await callCustomerTool(
        "lux_patch_account_launch_defaults",
        { body: { model: null }, idempotencyKey: randomUUID() },
        access,
        undefined,
        execute,
      );
      assert(!reset.isError, JSON.stringify(reset));
      const saved = await (
        await request("GET", "/account/launch-defaults")
      ).json();
      assert.deepEqual(saved, {
        execution: "openai_hosted",
        maxMinutes: 9,
        maxCostCents: 25,
      });
      const catalog = await (await request("GET", "/models")).json();
      assert.deepEqual(
        catalog.models.map((m: any) => m.id).sort(),
        [...MODEL_IDS].sort(),
      );
      const mcp = await callCustomerTool(
        "lux_get_models",
        {},
        access,
        undefined,
        execute,
      );
      assert(!mcp.isError, JSON.stringify(mcp));
      const mcpData = JSON.parse((mcp.content[0] as { text: string }).text);
      assert.deepEqual(mcpData.result, catalog);
      // Future model changes must not alter an unfinished run, revive a closed
      // test, restart a schedule, bypass permissions, or replace cleanup keys.
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://models.example.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          name: "Blocked agent",
          model: "gpt-6-luna",
          maxMinutes: 3,
          maxCostCents: 25,
        }),
      );
      const run = await new Runner(store).startRun(agent.id);
      await store.update("run", run.id, { state: "blocked" });
      const beforeRun = await store.get("run", run.id);
      await store.update("agent", agent.id, {
        nextRunAt: 123456,
        scheduleDisabledReason: "Budget exhausted",
        scheduledRunsTotal: 7,
      });
      assert.equal(
        (
          await request("PATCH", `/agents/${agent.id}`, {
            model: "claude-sonnet-5-5",
          })
        ).status,
        200,
      );
      assert.equal(
        (await store.get("agent", agent.id)).model,
        "claude-sonnet-5-5",
      );
      assert.deepEqual(await store.get("run", run.id), beforeRun);
      assert.equal((await store.get("agent", agent.id)).nextRunAt, 123456);
      assert.equal(
        (await store.get("agent", agent.id)).scheduleDisabledReason,
        "Budget exhausted",
      );
      // Other settings also belong to future runs. The unfinished run keeps
      // its snapshot, so editing the assignment must not change it.
      assert.equal(
        (
          await request("PATCH", `/agents/${agent.id}`, {
            model: "gpt-6-luna",
            maxActions: 30,
            task: "Edited during an unfinished run",
          })
        ).status,
        200,
      );
      const edited = await store.get("agent", agent.id);
      assert.equal(edited.maxActions, 30);
      assert.equal(edited.task, "Edited during an unfinished run");
      assert.deepEqual(await store.get("run", run.id), beforeRun);
      assert.equal(
        (
          await request(
            "PATCH",
            `/agents/${agent.id}`,
            { model: "gpt-6-luna" },
            ["read"],
          )
        ).status,
        403,
      );
      const proof = await callCustomerTool(
        "lux_patch_agents_by_id",
        {
          id: agent.id,
          body: { model: "gemini-4-hydrogen" },
          idempotencyKey: randomUUID(),
        },
        access,
        undefined,
        execute,
      );
      assert(!proof.isError, JSON.stringify(proof));
      const excluded = [];
      for (const kind of ["closed", "expired", "archived"] as const) {
        const p = await store.insert(
          "project",
          projectSchema.parse({ origin: `https://${kind}.example.test` }),
        );
        const a = await store.insert(
          "agent",
          agentSchema.parse({
            projectId: p.id,
            name: kind,
            model: "gpt-6-luna",
            maxActions: 20,
            maxMinutes: 3,
          }),
        );
        if (kind === "archived")
          await store.update("agent", a.id, {
            archivedAt: new Date().toISOString(),
          });
        else
          await store.query(
            "INSERT INTO lux_tests(id,owner,project_id,name,expires_at,cleanup_requested_at) VALUES($1,$2,$3,$4,now()+$5*interval '1 hour',$6)",
            [
              randomUUID(),
              owner,
              p.id,
              kind,
              kind === "expired" ? -1 : 1,
              kind === "closed" ? new Date() : null,
            ],
          );
        excluded.push(a.id);
      }
      const bulk = await request("PATCH", "/account/launch-defaults", {
        model: "claude-sonnet-5-5",
        applyToExistingAgents: true,
      });
      assert.equal(bulk.status, 200);
      const bulkResult = await bulk.json();
      assert.equal(bulkResult.model, "claude-sonnet-5-5");
      assert.deepEqual(
        bulkResult.agentModels.updated.map((a: { id: string }) => a.id),
        [agent.id],
      );
      assert.deepEqual(
        bulkResult.agentModels.skipped.map((a: { id: string }) => a.id).sort(),
        excluded.toSorted(),
      );
      assert(
        bulkResult.agentModels.skipped.every(
          (a: { reason: string }) => a.reason === "archived",
        ),
      );
      for (const id of excluded)
        assert.equal((await store.get("agent", id)).model, "gpt-6-luna");
      assert.deepEqual(await store.get("run", run.id), beforeRun);
      assert.equal(
        (
          await request("PATCH", "/account/launch-defaults", {
            applyToExistingAgents: true,
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await request(
            "PATCH",
            "/account/launch-defaults",
            { model: "claude-sonnet-5-5", applyToExistingAgents: true },
            ["read"],
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await request("PATCH", `/agents/${excluded[0]}`, {
            model: "claude-sonnet-5-5",
          })
        ).status,
        409,
      );
      assert.equal(
        (await store.query("SELECT count(*)::int n FROM lux_jobs")).rows[0].n,
        0,
      );
      await mkdir("test-results/model-commands", { recursive: true });
      await writeFile(
        "test-results/model-commands/defaults.json",
        JSON.stringify(
          {
            command:
              "LUX_TEST_DATABASE_URL=<disposable database> node --test test/model-defaults.test.ts",
            saved,
            models: catalog.models.length,
            paidCalls: 0,
            futureModelChangedWithoutChangingBlockedRun: true,
            archivedExclusions: bulkResult.agentModels.skipped,
          },
          null,
          2,
        ),
      );
    } finally {
      if (previousOrigin === undefined) delete process.env.APP_ORIGIN;
      else process.env.APP_ORIGIN = previousOrigin;
      await database().end();
      if (previousDatabase === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabase;
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
