// Failures: finding the runs of one project opens every run of the account, for
// a saved test, a project change or deletion, or the start of a repository
// check; a run of another project or account is returned; the newest run is not
// first; a project with unfinished cleanup looks clean or idle.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import type { Run } from "../src/domain.ts";
import { cleanupConfirmed } from "../src/customer-lifecycle.ts";
import { earlierCoverage } from "../src/known-bugs.ts";
import { requireProjectAccessIdle } from "../src/project-access.ts";

test(
  "finding one project's runs does not open the account's other runs",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const small = randomUUID();
    const empty = randomUUID();
    const run = (projectId: string, extra: object = {}) =>
      ({
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        agentId: randomUUID(),
        state: "completed",
        snapshot: {
          project: { id: projectId, name: "Shop" },
          agent: { mode: "vanilla", task: "Read the code" },
        },
        investigation: { branch: "main" },
        ...extra,
      }) as unknown as Run;
    const save = (rows: Run[], to = owner) =>
      pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,'run',(item->>'id')::uuid,item
         FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS items(item,position) ORDER BY position`,
        [to, JSON.stringify(rows)],
      );
    try {
      const older = run(small, {
        coverage: { tested: ["Cart"], notTested: ["Search"] },
      });
      await save([older]);
      for (let project = 0; project < 10; project++) {
        const id = randomUUID();
        await save(Array.from({ length: 300 }, () => run(id)));
      }
      const newer = run(small, {
        coverage: { tested: ["Search"], notTested: ["Profile"] },
      });
      await save([newer]);
      await save(
        [run(small, { state: "running" })],
        `clerk:user_${randomUUID()}`,
      );
      await pool.query("ANALYZE lux_records");

      const read: [string, unknown[] | undefined][] = [];
      const query = pool.query.bind(pool);
      t.mock.method(pool, "query", (sql: string, values?: unknown[]) => {
        if (/snapshot,project,id/.test(sql)) read.push([sql, values]);
        return query(sql, values);
      });

      assert.deepEqual(
        (await store.listRuns({ projectId: small })).map(({ id }) => id),
        [newer.id, older.id],
      );
      assert.deepEqual(await store.listRuns({ projectId: empty }), []);
      assert.equal(await cleanupConfirmed(store, { projectId: small }), true);
      await requireProjectAccessIdle(store, small);
      assert.deepEqual(await earlierCoverage(store, run(small)), [
        { tested: ["Search"], notTested: ["Profile"] },
        { tested: ["Cart"], notTested: ["Search"] },
      ]);

      assert.equal(read.length, 5);
      for (const [sql, values] of read) {
        const { rows } = await query(
          "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql,
          values,
        );
        const plan = rows[0]["QUERY PLAN"][0].Plan;
        const blocks = plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
        assert(blocks < 60, `${blocks} blocks read by ${sql}`);
      }

      await save([run(small, { state: "running" })]);
      assert.equal(await cleanupConfirmed(store, { projectId: small }), false);
      await assert.rejects(requireProjectAccessIdle(store, small), {
        status: 409,
      });
      await requireProjectAccessIdle(store, empty);
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
