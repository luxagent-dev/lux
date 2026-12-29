// Failures: looking for expired runs reads every run that is not old enough, in
// each of the background checks; an account that keeps evidence for a shorter
// or longer time than others is cleaned too late or too early; the next check
// is planned after a run expires.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { nextDispatchDue } from "../src/dispatch.ts";
import {
  deleteExpiredEvidence,
  evidenceMaintenanceStatus,
  saveEvidenceRetention,
  sweepExpiredEvidence,
} from "../src/evidence-retention.ts";
import { operationalHealth } from "../src/operation-backlog.ts";

const hour = 3_600_000;
const day = 24 * hour;

test(
  "finding expired runs does not read the runs that are too new",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    t.mock.method(console, "log", () => {});
    const now = Date.now();
    const store = new PostgresStore("test:expiry", pool);
    // As large as real runs, which Postgres stores out of line.
    const report = randomBytes(6000).toString("base64");
    const save = (owner: string, age: number, count = 1) =>
      pool.query(
        `WITH runs AS (INSERT INTO lux_records(owner,kind,id,data)
           SELECT $1,'run',id,jsonb_build_object('id',id,'state','completed','completedAt',$2::text,'report',$3||i)
           FROM (SELECT gen_random_uuid() id,i FROM generate_series(1,$4) i) ids RETURNING owner,id)
         INSERT INTO lux_records(owner,kind,id,data)
         SELECT owner,'evidence',gen_random_uuid(),jsonb_build_object('runId',id) FROM runs`,
        [owner, new Date(now - age).toISOString(), report, count],
      );
    const statements: [string, unknown[] | undefined][] = [];
    const query = pool.query.bind(pool);
    t.mock.method(pool, "query", (sql: string, values?: unknown[]) => {
      if (sql.includes("evidenceSweptFor")) statements.push([sql, values]);
      return query(sql, values);
    });
    const pending = async () =>
      (await evidenceMaintenanceStatus()).pending as number;
    const due = async () => (await nextDispatchDue(new Date(0))) ?? Infinity;
    try {
      await save(store.owner, 20 * day, 1000);
      await pool.query("ANALYZE lux_records");
      const read: Record<string, number> = {};
      for (const [name, action] of [
        ["clean up", () => deleteExpiredEvidence(20, Date.now() + 9000)],
        ["sweep", () => sweepExpiredEvidence(20, Date.now() + 5000)],
        ["health", () => operationalHealth(store)],
        ["next check", () => nextDispatchDue(new Date(0))],
      ] as const) {
        statements.length = 0;
        await action();
        read[name] = 0;
        for (const [sql, values] of statements.slice()) {
          if (sql.startsWith("UPDATE")) continue;
          const { rows } = await query(
            "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql,
            values,
          );
          const plan = rows[0]["QUERY PLAN"][0].Plan;
          read[name] += plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
        }
      }
      for (const blocks of Object.values(read))
        assert(blocks < 5000, `Blocks read: ${JSON.stringify(read)}`);

      // Each account's own time still decides.
      assert.equal(await pending(), 0);
      await save("test:default", 30 * day - hour);
      assert.equal(await pending(), 0);
      assert(Math.abs((await due()) - (now + hour)) < 1000);
      await save("test:default", 30 * day + hour);
      assert.equal(await pending(), 1);
      await saveEvidenceRetention(new PostgresStore("test:long", pool), {
        days: 365,
      });
      await save("test:long", 364 * day);
      assert.equal(await pending(), 1);
      await save("test:long", 366 * day);
      assert.equal(await pending(), 2);
      await saveEvidenceRetention(new PostgresStore("test:short", pool), {
        days: 1,
      });
      await save("test:short", day - hour);
      assert.equal(await pending(), 2);
      await save("test:short", day + hour);
      assert.equal(await pending(), 3);
      await saveEvidenceRetention(store, { days: 20 });
      assert.equal(await pending(), 1003);
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
