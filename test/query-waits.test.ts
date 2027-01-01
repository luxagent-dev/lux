// Failures: one slow answer, or a new connection, splits questions that were
// asked together; questions asked one after another count as one; a question
// that fails stops the count; a question nobody waits for is never answered.
import test from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { performanceDatabase } from "./performance-database.ts";
import { queryWaits } from "./query-waits.ts";

test("waits follow the answers, not the time they take", async (t) => {
  const db = await performanceDatabase();
  const pool = new Pool({ connectionString: db.url, max: 5 });
  const ask = (seconds = 0) => pool.query("SELECT pg_sleep($1)", [seconds]);
  const chain = async (...seconds: number[]) => {
    for (const second of seconds) await ask(second);
  };
  try {
    // The pool is empty, so the first step also opens the connections.
    const together = await queryWaits(t, () =>
      Promise.all([chain(0.15, 0), chain(0, 0.15), chain(0, 0)]),
    );
    assert.equal(together.waits, 2);
    assert.equal(together.statements.length, 6);
    assert.equal((await queryWaits(t, () => chain(0, 0, 0, 0))).waits, 4);

    const failed = await queryWaits(t, async () => {
      await Promise.all([
        assert.rejects(pool.query("SELECT 1/0"), { code: "22012" }),
        ask(),
      ]);
      await ask();
    });
    assert.equal(failed.waits, 2);

    let left: Promise<unknown> | undefined;
    await queryWaits(t, async () => {
      left = ask();
    });
    await left;
  } finally {
    await pool.end();
    await db.close();
  }
});
