// Failures: each refresh of the operator pages reads every run that any account
// ever saved; a run at the start of the period is left out or an earlier one is
// counted; a time without milliseconds selects other runs; unfinished runs that
// started before the period are not counted as working or waiting; the last
// success is missed because the run started before the period.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { readOperatorOverview } from "../src/operator-overview.ts";
import { listOperatorRuns } from "../src/operator-runs.ts";

const minute = 60_000;
const day = 24 * 60 * minute;

test(
  "operator pages read the runs of their period only",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.LUX_OPERATOR_USER_IDS = "user_platform_owner";
    delete process.env.AXIOM_QUERY_TOKEN;
    const pool = database();
    // Keep each query and its EXPLAIN on the same connection. PostgreSQL
    // counts extra reads the first time a connection uses a sort.
    pool.options.max = 1;
    const store = new PostgresStore("clerk:user_platform_owner", pool);
    const now = Date.now();
    const at = (age: number) => new Date(now - age).toISOString();
    // As large as real runs, which Postgres stores out of line.
    const report = randomBytes(6000).toString("base64");
    const save = async (data: Record<string, unknown>, count = 1) => {
      const { rows } = await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,'run',id,$2::jsonb||jsonb_build_object('id',id,'report',$3||i)
         FROM (SELECT gen_random_uuid() id,i FROM generate_series(1,$4) i) ids
         RETURNING id`,
        [`clerk:user_${randomUUID()}`, data, report, count],
      );
      return rows[0].id as string;
    };
    const statements: [string, unknown[] | undefined][] = [];
    const query = pool.query.bind(pool);
    t.mock.method(pool, "query", (sql: string, values?: unknown[]) => {
      if (/^\s*(WITH|SELECT)/.test(sql) && sql.includes("kind='run'"))
        statements.push([sql, values]);
      return query(sql, values);
    });
    const blocks = async () => {
      let read = 0;
      for (const [sql, values] of statements.splice(0)) {
        const { rows } = await query(
          "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql,
          values,
        );
        const plan = rows[0]["QUERY PLAN"][0].Plan;
        read += plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
      }
      return read;
    };
    const work = async (window: string) => {
      const overview = await readOperatorOverview(store, { window });
      assert("data" in overview.work, JSON.stringify(overview.work));
      return overview.work.data.runs;
    };
    try {
      await save(
        { state: "completed", createdAt: at(40 * day), completedAt: at(9e8) },
        1000,
      );
      // Both ended last, long after they started. Only one of them succeeded.
      const success = at(3 * minute);
      await save({
        state: "completed",
        createdAt: at(20 * day),
        completedAt: success,
      });
      await save({
        state: "stopped",
        stopReason: "Stopped by user",
        createdAt: at(20 * day),
        completedAt: at(minute),
      });
      for (const state of ["running", "paused", "blocked"])
        await save({ state, createdAt: at(20 * day) });
      await save({
        state: "blocked",
        createdAt: at(20 * day),
        completedAt: at(19 * day),
      });
      const failed = await save({
        state: "failed",
        createdAt: at(10 * minute),
        completedAt: at(9 * minute),
      });
      const recent = await save({ state: "queued", createdAt: at(2 * minute) });
      // Most saved records are the activity of runs.
      await query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,'event',gen_random_uuid(),jsonb_build_object('message',$2::text)
         FROM generate_series(1,20000)`,
        [store.owner, "Opened the cart. ".repeat(20)],
      );
      await query("ANALYZE lux_records");

      const read: Record<string, number> = {};
      const runs = await work("1h");
      read.overview = await blocks();
      const list = await listOperatorRuns(store, {});
      read.runs = await blocks();
      // Reading every saved run takes over 8,000. These pages take 170 to 400,
      // and a little more while Postgres tidies the table in the background.
      for (const count of Object.values(read))
        assert(count < 1000, `Blocks read: ${JSON.stringify(read)}`);

      assert.deepEqual([runs.active, runs.waiting], [2, 2]);
      assert.equal(runs.lastSucceededAt, success);
      const total = (key: "started" | "failed") =>
        runs.buckets.reduce((sum, bucket) => sum + bucket[key], 0);
      assert.deepEqual([total("started"), total("failed")], [2, 1]);
      assert.deepEqual(runs.problems, [
        { reason: "The agent did not start", runs: 1, accounts: 1 },
      ]);
      const ids = async (input: Record<string, string>) =>
        (await listOperatorRuns(store, input)).runs.map(
          (run) => (run as unknown as { id: string }).id,
        );
      assert.deepEqual(
        list.runs.map((run) => (run as unknown as { id: string }).id),
        [recent, failed],
      );
      assert.deepEqual(await ids({ since: at(10 * minute) }), [recent, failed]);
      assert.deepEqual(await ids({ since: at(10 * minute - 1) }), [recent]);
      const second = await save({
        state: "queued",
        createdAt: "2026-01-01T10:00:00.000Z",
      });
      assert.equal(
        (await ids({ since: "2026-01-01T10:00:00Z", state: "queued" })).at(0),
        second,
      );
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
