// Failures: opening a long step looks up each of its saved parts one by one;
// the parts are joined out of order; a missing part, or a part of another
// run, is accepted.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { saveTrace, traceStep } from "../src/traces.ts";
import type { Run } from "../src/domain.ts";

test(
  "opening a long step looks up its parts together",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    const run = async () => {
      const id = randomUUID();
      const data = {
        id,
        state: "completed",
        phase: "explore",
        completedAt: new Date().toISOString(),
        snapshot: { project: {}, agent: {} },
      };
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [store.owner, id, data],
      );
      return data as unknown as Run;
    };
    let statements = 0;
    const query = store.query.bind(store);
    t.mock.method(store, "query", (...args: Parameters<typeof query>) => {
      statements++;
      return query(...args);
    });
    const step = async (owner: Run, size: number) => {
      const text = randomBytes(size / 2).toString("hex");
      const saved = await saveTrace(
        store,
        owner,
        traceStep(owner, randomUUID(), {
          type: "tool",
          name: "Read a file",
          status: "completed",
          timing: "observed",
        }),
        { text },
      );
      return { id: saved.id, parts: saved.trace!.parts!, text };
    };
    const open = async (id: string) => {
      statements = 0;
      const item = await store.get("evidence", id);
      return { body: item.observation.body, statements };
    };
    const change = (id: string, path: string[], value: string) =>
      pool.query(
        "UPDATE lux_records SET data=jsonb_set(data,$3,$4) WHERE owner=$1 AND id=$2",
        [store.owner, id, path, JSON.stringify(value)],
      );
    try {
      const mine = await run();
      const short = await step(mine, 40000),
        long = await step(mine, 700000);
      assert.equal(short.parts.length, 1);
      assert(long.parts.length > 20);
      const one = await open(short.id),
        many = await open(long.id);
      assert.equal(many.body, JSON.stringify({ text: long.text }));
      assert.equal(
        many.statements,
        one.statements,
        `1 part takes ${one.statements} statements; ${long.parts.length} take ${many.statements}`,
      );

      const other = await run();
      await change(long.parts[9]!, ["runId"], other.id);
      await assert.rejects(open(long.id), /Invalid evidence reference/);
      await change(long.parts[9]!, ["runId"], mine.id);
      assert.equal((await open(long.id)).body, many.body);
      const missing = await step(mine, 100000);
      await pool.query("DELETE FROM lux_records WHERE owner=$1 AND id=$2", [
        store.owner,
        missing.parts[1],
      ]);
      await assert.rejects(open(missing.id), {
        message: "evidence not found.",
        status: 404,
      });
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
