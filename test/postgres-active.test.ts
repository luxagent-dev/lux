import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { PostgresStore } from "../src/postgres.ts";
import { ACTIVE, agentSchema, projectSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";

test(
  "active runs are filtered in PostgreSQL without changing records or order",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `active_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    const pool = new Pool({
      connectionString: url,
      options: `-c search_path=${schema}`,
    });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      await pool.query(
        await readFile(
          new URL("../migrations/001_hosted.sql", import.meta.url),
          "utf8",
        ),
      );
      const store = new PostgresStore("alice", pool);
      assert.deepEqual(await store.active(), []);
      const project = await store.insert(
        "project",
        projectSchema.parse({ name: "Target", origin: "https://target.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          mode: "first",
          projectId: project.id,
          name: "Login",
          task: "Test login",
          rules: [{ path: "/login", methods: ["GET"] }],
        }),
      );
      const runner = new Runner(store);
      const run = await runner.startRun(agent.id);
      const states = [...ACTIVE, "completed", "stopped", "failed"];
      for (const state of states) {
        const id = randomUUID();
        await pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
          [store.owner, id, { ...run, id, state, agentId: randomUUID() }],
        );
      }
      // Old history must not be sent back to the application.
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) SELECT $1,'run',gen_random_uuid(),$2::jsonb FROM generate_series(1,1000)",
        [store.owner, { ...run, state: "completed" }],
      );
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES('bob','run',$1,$2),('alice','project',$3,$2)",
        [randomUUID(), { ...run, state: "running" }, randomUUID()],
      );
      const history = await store.list("run");
      const expected = history.filter((row) => ACTIVE.includes(row.state));
      const query = store.query.bind(store);
      const returned: number[] = [];
      const spy = t.mock.method(
        store,
        "query",
        async (sql: string, values?: unknown[]) => {
          const result = await query(sql, values);
          returned.push(result.rows.length);
          return result;
        },
      );
      assert.deepEqual(await store.active(), expected);
      assert.deepEqual(returned, [expected.length]);
      spy.mock.restore();
      assert.equal(history.length - expected.length, 1003);
      assert.deepEqual(
        new Set(expected.map((row) => row.state)),
        new Set(ACTIVE),
      );
      assert.deepEqual(await new PostgresStore("empty", pool).active(), []);

      await store.update("run", run.id, { state: "blocked" });
      await assert.rejects(() => runner.startRun(agent.id), /unfinished run/);
      await assert.rejects(
        () =>
          store.transaction(async () => {
            await store.update("run", run.id, { state: "completed" });
            assert(!(await store.active()).some((row) => row.id === run.id));
            throw new Error("rollback active-state test");
          }),
        /rollback active-state test/,
      );
      assert.equal(
        (await store.active()).find((row) => row.id === run.id)?.state,
        "blocked",
      );
      assert.equal((await store.list("run")).length, history.length);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
);
