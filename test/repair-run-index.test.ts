// Failures: looking for fix runs reads every run the account ever made, in the
// background check each minute or on the project page; a fix run is missed; a
// run of another account or project is returned.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { projectSchema, type Run } from "../src/domain.ts";
import { repairStatus } from "../src/repair.ts";
import {
  enqueueAutomaticRepairs,
  enqueueRepairFeedback,
} from "../src/repair-dispatch.ts";
import {
  settleRepairForRetry,
  settleStuckRepair,
} from "../src/repair-settle.ts";

test(
  "finding fix runs does not read every run",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const store = new PostgresStore("test:fixes", pool);
    try {
      const project = await store.insert("project", {
        ...projectSchema.parse({ name: "Shop", origin: "https://shop.test" }),
        repairSettings: {
          enabled: true,
          repository: "acme/shop",
          installationId: 1,
        },
      } as never);
      const now = Date.now();
      const save = async (data: Partial<Run>, owner = store.owner) => {
        const id = randomUUID();
        await pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
          [
            owner,
            id,
            {
              id,
              state: "completed",
              createdAt: new Date(now).toISOString(),
              completedAt: new Date(now).toISOString(),
              snapshot: { project: { id: project.id }, agent: {} },
              ...data,
            },
          ],
        );
        return id;
      };
      // As large as real runs, which Postgres stores out of line.
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,'run',id,jsonb_build_object('id',id,'state','completed','createdAt',$2::text,
           'completedAt',$2::text,'report',$3||i,'snapshot',jsonb_build_object('project',jsonb_build_object('id',$4::text)))
         FROM (SELECT gen_random_uuid() AS id,i FROM generate_series(1,1500) i) runs`,
        [
          store.owner,
          new Date(now).toISOString(),
          randomBytes(6000).toString("base64"),
          project.id,
        ],
      );
      const findingId = randomUUID();
      const repair = { findingId, revision: 3 } as Run["repair"];
      const first = await save({ repair });
      const latest = await save({
        repair,
        createdAt: new Date(now + 1000).toISOString(),
      });
      await save({ repair }, "test:other");
      await save({
        repair,
        snapshot: { project: { id: randomUUID() }, agent: {} } as never,
      });
      await store.insert("finding", {
        projectId: project.id,
        runId: latest,
        title: "Checkout fails",
        status: "confirmed",
      } as never);
      await pool.query("ANALYZE lux_records");

      const statements: [string, unknown[] | undefined][] = [];
      const query = pool.query.bind(pool);
      t.mock.method(pool, "query", (sql: string, values?: unknown[]) => {
        if (/^\s*(SELECT|WITH)/.test(sql) && sql.includes("repair"))
          statements.push([sql, values]);
        return query(sql, values);
      });
      const read: Record<string, number> = {};
      const measured = async <T>(name: string, action: () => Promise<T>) => {
        statements.length = 0;
        const result = await action();
        read[name] = 0;
        for (const [sql, values] of statements.slice()) {
          const { rows } = await query(
            "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql,
            values,
          );
          const plan = rows[0]["QUERY PLAN"][0].Plan;
          read[name] += plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
        }
        return result;
      };
      const status = await measured("project page", () =>
        repairStatus(store, project.id),
      );
      assert.deepEqual(
        status.attempts.map((attempt) => attempt.id),
        [latest, first],
      );
      const retry = await measured("retry", () =>
        settleRepairForRetry(store, findingId),
      );
      assert.equal(retry, undefined);
      await measured("automatic fixes", () => enqueueAutomaticRepairs(store));
      await measured("review comments", () => enqueueRepairFeedback(store));
      await measured("stuck fixes", () =>
        settleStuckRepair(store, Date.now() + 60000),
      );
      for (const [name, blocks] of Object.entries(read))
        assert(blocks < 300, `${name}: ${JSON.stringify(read)}`);
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
