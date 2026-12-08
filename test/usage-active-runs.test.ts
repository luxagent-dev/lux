// Failure modes: hosted runs without a Lux worker are left out of the usage
// count, so the account looks idle while admission refuses new runs; finished
// runs keep a slot; another account's runs leak into this account's count;
// the account API and the saved workspace state disagree.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { hostedAPI } from "../src/hosted-api.ts";

test(
  "usage counts hosted runs that hold a concurrency slot",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `usage_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
    process.env.LUX_CSRF_SECRET = randomBytes(32).toString("hex");
    process.env.APP_ORIGIN = "https://lux.example.test";
    const pool = database();
    t.mock.method(globalThis, "fetch", async () => {
      throw Error("This check must not contact paid services.");
    });
    const owner = `clerk:usage_${randomUUID()}`;
    const other = `clerk:usage_${randomUUID()}`;
    const store = new PostgresStore(owner);
    const account = async (who: string) =>
      (
        await hostedAPI(
          new Request("https://lux.example.test/api/v1/account"),
          who,
        )
      ).json();
    const state = async (who: string) =>
      (
        await (
          await hostedAPI(
            new Request("https://lux.example.test/api/state"),
            who,
          )
        ).json()
      ).usage;
    try {
      await migrate(pool);
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id, task: "Check sign-in" }),
      );
      const run = (runState: string) =>
        store.insert("run", {
          agentId: agent.id,
          projectId: project.id,
          state: runState,
          phase: "explore",
          execution: "openai_hosted",
          createdAt: new Date().toISOString(),
          snapshot: { agent, project },
        } as any);
      await run("running");
      await run("completed");
      const usage = await account(owner);
      assert.equal(usage.activeRuns, 1);
      assert.equal(usage.activeWorkers, 0);
      assert.equal(usage.concurrentRuns, 2);
      assert.equal((await state(owner)).activeRuns, 1);
      assert.equal((await account(other)).activeRuns, 0);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
