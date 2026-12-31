// Failures: the account page reads its limits twice and asks for each number
// after the one before it; a number belongs to another account; a lowered limit,
// this month's use or the days that evidence is kept are wrong.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";

test(
  "the account page asks for its numbers together and once",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const other = `workspace:${randomUUID()}`;
      for (const [owner, runs, cents, used] of [
        [f.workspace, 3, 5000, 700],
        [other, 9, 9000, 900],
      ] as const) {
        await f.pool.query(
          "INSERT INTO lux_allowances(owner,concurrent_runs,monthly_cents) VALUES($1,4,8000)",
          [owner],
        );
        await f.pool.query(
          "INSERT INTO lux_limits(owner,concurrent_runs,monthly_cents) VALUES($1,$2,$3)",
          [owner, runs, cents],
        );
        await f.pool.query(
          "INSERT INTO lux_usage(owner,month,cents) VALUES($1,date_trunc('month',now() AT TIME ZONE 'UTC')::date,$2)",
          [owner, used],
        );
        await f.pool.query(
          "INSERT INTO lux_evidence_retention(owner,days) VALUES($1,$2)",
          [owner, runs],
        );
      }
      await f.save("run", {
        state: "testing",
        execution: "openai_hosted",
        snapshot: { agent: {}, project: {} },
      });
      const read = await f.waits(t, "/account");
      assert.equal(read.result.status, 200);
      const page = await read.result.json();
      assert.equal(
        read.statements.filter((sql) => sql.includes("lux_allowances")).length,
        1,
      );
      assert(read.waits <= 5, `${read.waits} waits`);
      assert.deepEqual(page.limits, {
        concurrent_runs: 3,
        monthly_cents: 5000,
      });
      assert.deepEqual(page.allowance, {
        concurrent_runs: 4,
        monthly_cents: 8000,
      });
      assert.equal(page.usedCents, 700);
      assert.equal(page.remainingCents, 4300);
      assert.equal(page.activeRuns, 1);
      assert.equal(page.evidenceRetention.days, 3);
      const own = person();
      const personal = await (
        await f.open("/account", { actor: own, owner: own })
      ).json();
      assert.equal(personal.usedCents, 0);
      assert.equal(personal.activeRuns, 0);
      assert.equal(personal.owner, own);
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
