// New projects check findings automatically, within a small lifetime budget.
// Failures: a creation path skips the default; a project that existed before
// starts spending because it was reused or edited; a temporary test starts
// spending; turning checks off does not last.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore, database } from "../src/postgres.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { customerRequest } from "../src/customer-requests.ts";
import { projectSchema } from "../src/domain.ts";

test(
  "new projects verify findings by default and existing projects do not change",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const previousOrigin = process.env.APP_ORIGIN;
    const previousDatabase = process.env.DATABASE_URL;
    process.env.APP_ORIGIN = "https://lux.test";
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url });
    const schema = `project_defaults_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    const pool = new Pool({ connectionString: isolated.toString() });
    try {
      await migrate(pool);
      const owner = `clerk:project_defaults_${randomUUID()}`;
      const store = new PostgresStore(owner, pool);
      const access = {
        owner,
        id: "synthetic-project-defaults",
        scopes: ["read", "write", "run"],
      };
      const request = async (method: string, path: string, body?: unknown) => {
        const r = new Request(`https://lux.test/api/v1${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            "idempotency-key": randomUUID(),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const response = await customerRequest(
          r,
          access,
          (q) => hostedAPI(q, owner, access, store),
          store,
        ).catch(failure);
        const text = await response.text();
        assert(response.ok, `${method} ${path}: ${response.status} ${text}`);
        return JSON.parse(text);
      };
      const settings = async (id: string) =>
        (await request("GET", `/projects/${id}/verification`)).settings;
      const on = { enabled: true, maxCostCents: 25, totalBudgetCents: 100 };

      const created = await request("POST", "/projects", {
        origin: "https://created.example.com",
      });
      assert.deepEqual(await settings(created.id), on);
      assert(created.verificationEnabledAt);
      const setup = await request("POST", "/setup", {
        project: { origin: "https://setup.example.com" },
      });
      assert.deepEqual(await settings(setup.project.id), on);
      assert.match(setup.agent.task, /matters to customers/);

      // A temporary test keeps its own limits, so it adds no checks.
      const temporary = await request("POST", "/tests", {
        name: "Temporary",
        project: { origin: "https://temporary.example.com" },
      });
      assert.equal((await settings(temporary.project.id)).enabled, false);

      // Saved before the default existed, so it has no verification settings.
      const legacy = await store.insert(
        "project",
        projectSchema.parse({
          name: "Legacy",
          origin: "https://legacy.example.com",
        }),
      );
      await request("POST", "/setup", {
        project: { origin: "https://legacy.example.com" },
        reuseProject: true,
      });
      await request("PATCH", `/projects/${legacy.id}`, { notes: "Edited." });
      assert.equal((await settings(legacy.id)).enabled, false);

      await request("PUT", `/projects/${created.id}/verification`, {
        ...on,
        enabled: false,
      });
      await request("PATCH", `/projects/${created.id}`, { notes: "Edited." });
      assert.equal((await settings(created.id)).enabled, false);
    } finally {
      await database().end();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      if (previousOrigin === undefined) delete process.env.APP_ORIGIN;
      else process.env.APP_ORIGIN = previousOrigin;
      if (previousDatabase === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabase;
    }
  },
);
