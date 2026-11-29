// Failures: changing the model erases launch budgets; concurrent partial updates
// lose fields; reset removes unrelated defaults; unknown IDs enter storage;
// read-only tokens mutate preferences; API and MCP expose different catalogs.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { customerRequest } from "../src/customer-requests.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { MODEL_IDS } from "../src/models.ts";

test(
  "partial model defaults agree across REST, MCP and PostgreSQL",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const previousOrigin = process.env.APP_ORIGIN;
    process.env.APP_ORIGIN = "https://lux.test";
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url });
    const schema = `model_commands_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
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
            execution: "local_worker",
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
          execution: "local_worker",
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
          execution: "local_worker",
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
      const execute = (q: Request, _owner: string, allowed: typeof access) =>
        hostedAPI(q, owner, allowed, store);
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
        execution: "local_worker",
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
          },
          null,
          2,
        ),
      );
    } finally {
      if (previousOrigin === undefined) delete process.env.APP_ORIGIN;
      else process.env.APP_ORIGIN = previousOrigin;
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
