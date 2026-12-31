// Failures: saving the bug states loads every bug's report to see which states
// are in use; a state with bugs can be removed, also one that only a closed or
// repeated bug uses; a bug without a state, or a bug of another account, stops
// the save; a refused save changes the states.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import {
  defaultWorkflow,
  getFindingWorkflow,
  saveFindingWorkflow,
} from "../src/finding-queue.ts";

test(
  "saving the bug states does not load the bugs",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const save = (to: string, rows: object[]) =>
      pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,'finding',id,item||jsonb_build_object('id',id)
         FROM (SELECT gen_random_uuid() AS id,item FROM jsonb_array_elements($2::jsonb) item) items`,
        [to, JSON.stringify(rows)],
      );
    const bug = (extra: object = {}) => ({
      title: "Checkout fails",
      status: "confirmed",
      actual: randomBytes(600).toString("base64"),
      queueState: "triage",
      ...extra,
    });
    let bytes = 0;
    const query = PostgresStore.prototype.query;
    t.mock.method(
      PostgresStore.prototype,
      "query",
      async function (this: PostgresStore, sql: string, values?: unknown[]) {
        const result = await query.call(this, sql, values);
        bytes += JSON.stringify(result.rows).length;
        return result;
      },
    );
    const extra = {
      key: "waiting",
      name: "Waiting",
      category: "open" as const,
    };
    const states = [...defaultWorkflow, extra];
    try {
      await save(owner, [
        ...Array.from({ length: 1000 }, () => bug()),
        bug({ queueState: undefined }),
        bug({ queueState: "" }),
        bug({ queueState: null }),
      ]);
      // Another account's states are its own.
      await save(`clerk:user_${randomUUID()}`, [bug({ queueState: "mine" })]);
      bytes = 0;
      assert.deepEqual(await saveFindingWorkflow(store, { states }), {
        states,
      });
      assert(bytes < 5_000, `Read ${bytes} bytes`);
      assert.deepEqual(await getFindingWorkflow(store), { states });

      await save(owner, [
        bug({
          status: "duplicate",
          queueState: "waiting",
          duplicateOf: randomUUID(),
        }),
      ]);
      await assert.rejects(
        saveFindingWorkflow(store, { states: defaultWorkflow }),
        { status: 409, message: /Move findings out of states/ },
      );
      assert.deepEqual(await getFindingWorkflow(store), { states });
      await saveFindingWorkflow(store, { states });
      await pool.query(
        `UPDATE lux_records SET data=data||'{"queueState":"triage"}'
         WHERE owner=$1 AND data->>'queueState'='waiting'`,
        [owner],
      );
      await saveFindingWorkflow(store, { states: defaultWorkflow });
      assert.deepEqual(await getFindingWorkflow(store), {
        states: defaultWorkflow,
      });
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
