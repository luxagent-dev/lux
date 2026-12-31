import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool, type QueryResult } from "pg";
import { PostgresStore } from "../src/postgres.ts";
import {
  accountLimits,
  changeAllowance,
  recordReservation,
  settleReservation,
  allowanceChangeSchema,
} from "../src/account-allowances.ts";
import { isOperator as operator } from "../src/operator-access.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";
import { usageLedger } from "../src/hosted-runs.ts";

test("allowance validation and operator identity fail closed", async () => {
  const old = process.env.LUX_OPERATOR_USER_IDS;
  const isOperator = (owner: string) =>
    operator({
      owner,
      query: async () => ({ rows: [] }) as unknown as QueryResult,
    });
  try {
    delete process.env.LUX_OPERATOR_USER_IDS;
    assert(!(await isOperator("clerk:user_owner")));
    process.env.LUX_OPERATOR_USER_IDS = " user_owner , user_second ";
    assert(await isOperator("clerk:user_owner"));
    assert(!(await isOperator("clerk:user_owner_extra")));
    assert(!(await isOperator("user_owner")));
    for (const value of [-1, 0, 1.5, 100000001, Infinity])
      assert(
        !allowanceChangeSchema.safeParse({
          monthlyCents: value,
          concurrentRuns: 2,
          reason: "test",
        }).success,
      );
    assert(
      !allowanceChangeSchema.safeParse({
        monthlyCents: 3000,
        concurrentRuns: 21,
        reason: "test",
      }).success,
    );
    assert(
      !allowanceChangeSchema.safeParse({
        monthlyCents: 3000,
        concurrentRuns: 2,
        reason: " ",
      }).success,
    );
  } finally {
    if (old === undefined) delete process.env.LUX_OPERATOR_USER_IDS;
    else process.env.LUX_OPERATOR_USER_IDS = old;
  }
});

test(
  "operator grants, user limits, audit, and exactly-once usage settlement",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url });
    const schema = `allowances_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({ connectionString: isolated.href });
    const owner = "clerk:user_allowance_test";
    const store = new PostgresStore(owner, pool);
    const oldOperator = process.env.LUX_OPERATOR_USER_IDS;
    process.env.LUX_OPERATOR_USER_IDS = "user_operator_test";
    process.env.LUX_CSRF_SECRET = "allowance-test-csrf";
    process.env.APP_ORIGIN = "https://lux.test";
    try {
      const files = (await readdir(new URL("../migrations/", import.meta.url)))
        .filter((f) => f.endsWith(".sql"))
        .sort();
      for (const file of files)
        await pool.query(
          await readFile(
            new URL(`../migrations/${file}`, import.meta.url),
            "utf8",
          ),
        );
      assert.equal((await accountLimits(store)).monthly_cents, 10000);
      const operator = "clerk:user_operator_test";
      const request = (
        path: string,
        body: unknown,
        actor = owner,
        origin = "https://lux.test",
      ) =>
        new Request(`https://lux.test/api${path}`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            origin,
            "x-lux-csrf": csrf(actor),
          },
          body: JSON.stringify(body),
        });
      const change = {
        monthlyCents: 3000,
        concurrentRuns: 2,
        reason: "Creator allowance",
        applyToUserLimits: true,
      };
      const path = "/operator/accounts/user_allowance_test/allowance";
      await assert.rejects(
        hostedAPI(request(path, change), owner, undefined, store),
        /Operator access/,
      );
      await assert.rejects(
        hostedAPI(
          request(path, change, operator, "https://evil.test"),
          operator,
          undefined,
          new PostgresStore(operator, pool),
        ),
        /Cross-origin/,
      );
      await assert.rejects(
        hostedAPI(
          request(path, change, operator),
          operator,
          {
            owner: operator,
            scopes: ["read", "write", "run", "cleanup"],
          } as never,
          new PostgresStore(operator, pool),
        ),
      );
      assert.equal(
        (
          await hostedAPI(
            request(path, change, operator),
            operator,
            undefined,
            new PostgresStore(operator, pool),
          )
        ).status,
        200,
      );
      assert.equal((await accountLimits(store)).monthly_cents, 3000);
      assert.equal(
        (await accountLimits(new PostgresStore("clerk:user_other", pool)))
          .monthly_cents,
        10000,
      );
      const audit = (await pool.query("SELECT * FROM lux_allowance_audit"))
        .rows;
      assert.equal(audit.length, 1);
      assert.equal(audit[0].actor, operator);
      assert.equal(audit[0].previous_value.allowed_monthly_cents, 10000);
      assert.equal(audit[0].new_value.allowed_monthly_cents, 3000);
      for (const monthlyCents of [200, 2500])
        assert.equal(
          (
            await hostedAPI(
              request("/account", { monthlyCents, concurrentRuns: 2 }),
              owner,
              undefined,
              store,
            )
          ).status,
          200,
        );
      await assert.rejects(
        hostedAPI(
          request("/account", { monthlyCents: 3001, concurrentRuns: 2 }),
          owner,
          undefined,
          store,
        ),
        /exceed your account allowance/,
      );
      // Raising the allowance does not silently raise user-selected limits.
      await changeAllowance(store, operator, {
        monthlyCents: 4000,
        concurrentRuns: 3,
        reason: "Additional capacity",
      });
      assert.equal((await accountLimits(store)).monthly_cents, 2500);
      await changeAllowance(store, operator, {
        monthlyCents: 1000,
        concurrentRuns: 1,
        reason: "Reduce allowance",
      });
      assert.equal((await accountLimits(store)).monthly_cents, 1000);
      assert.equal((await accountLimits(store)).concurrent_runs, 1);

      async function reservation(
        cents: number,
        elapsedSeconds: number | null,
        state = "retired",
        costMicros?: number,
      ) {
        const runId = randomUUID(),
          attemptId = randomUUID();
        await store.query(
          `INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,expires_at,state,started_at,compute_stopped_at)
        VALUES($1,$2,'','',$3,now()+interval '30 minutes',$4,
          CASE WHEN $5::int IS NULL THEN NULL ELSE now()-$5*interval '1 second' END,
          CASE WHEN $5::int IS NULL THEN NULL ELSE now() END)`,
          [runId, owner, attemptId, state, elapsedSeconds],
        );
        if (costMicros !== undefined) {
          await store.query(
            "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
            [
              owner,
              runId,
              {
                id: runId,
                state: "completed",
                execution: "local_worker",
                createdAt: new Date().toISOString(),
                snapshot: { agent: { mode: "first", maxCostCents: cents } },
              },
            ],
          );
          await store.query(
            `INSERT INTO lux_model_usage(owner,run_id,attempt_id,session_id,turn_id,phase,model,state,estimated_usd_micros)
            VALUES($1,$2,$3,$4,'turn','explore','gpt-test','estimated',$5)`,
            [owner, runId, attemptId, `session-${runId}`, costMicros],
          );
        }
        await store.transaction(async () => {
          for (const account of ["__platform__", owner])
            await store.query(
              `INSERT INTO lux_usage(owner,month,cents) VALUES($1,date_trunc('month',now())::date,$2)
            ON CONFLICT(owner,month) DO UPDATE SET cents=lux_usage.cents+EXCLUDED.cents`,
              [account, cents],
            );
          await recordReservation(store, { id: runId }, attemptId, 10, cents);
        });
        return { runId, attemptId };
      }
      const platformCents = async (month = "date_trunc('month',now())::date") =>
        (
          await pool.query(
            `SELECT cents FROM lux_usage WHERE owner='__platform__' AND month=${month}`,
          )
        ).rows[0].cents;
      // A run reserves its cost limit and is charged its actual cost.
      const active = await reservation(300, 61, "active", 1_234_567);
      assert.equal((await usageLedger(store)).reservedCents, 300);
      await assert.rejects(
        settleReservation(store, active.runId, active.attemptId),
        /retirement/,
      );
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        active.runId,
      ]);
      await Promise.all([
        settleReservation(store, active.runId, active.attemptId),
        settleReservation(
          new PostgresStore(owner, pool),
          active.runId,
          active.attemptId,
        ),
      ]);
      assert.equal((await usageLedger(store)).reservedCents, 0);
      assert.equal((await usageLedger(store)).usedCents, 124);
      assert.equal(await platformCents(), 124);
      // A queued run that never started refunds its whole reservation.
      const queued = await reservation(300, null);
      await settleReservation(store, queued.runId, queued.attemptId);
      assert.equal((await usageLedger(store)).usedCents, 124);
      // Unknown worker end time keeps the reservation intact.
      const uncertain = await reservation(300, 60);
      await store.query(
        "UPDATE lux_jobs SET compute_stopped_at=NULL WHERE run_id=$1",
        [uncertain.runId],
      );
      await assert.rejects(
        settleReservation(store, uncertain.runId, uncertain.attemptId),
        /end time/,
      );
      assert.equal((await usageLedger(store)).reservedCents, 300);
      await store.query(
        "UPDATE lux_jobs SET compute_stopped_at=started_at+interval '1 minute' WHERE run_id=$1",
        [uncertain.runId],
      );
      // A stale cleanup attempt cannot settle a replacement worker.
      await assert.rejects(
        settleReservation(store, uncertain.runId, randomUUID()),
        /retirement/,
      );
      await settleReservation(store, uncertain.runId, uncertain.attemptId);
      assert.equal((await usageLedger(store)).usedCents, 124);
      // Charge overruns, not just the reservation ceiling.
      const overrun = await reservation(1, 121, "retired", 25_000);
      await settleReservation(store, overrun.runId, overrun.attemptId);
      assert.equal((await usageLedger(store)).usedCents, 127);
      // Settlement adjusts the reservation month, even after month rollover.
      const rollover = await reservation(300, 61, "retired", 10_000);
      await store.query(
        "UPDATE lux_usage SET cents=cents-300 WHERE month=date_trunc('month',now())::date",
      );
      await store.query(
        "INSERT INTO lux_usage(owner,month,cents) VALUES($1,'2000-01-01',300),('__platform__','2000-01-01',300)",
        [owner],
      );
      await store.query(
        "UPDATE lux_reservations SET month='2000-01-01' WHERE attempt_id=$1",
        [rollover.attemptId],
      );
      await settleReservation(store, rollover.runId, rollover.attemptId);
      assert.equal((await usageLedger(store)).usedCents, 127);
      assert.equal(await platformCents("'2000-01-01'"), 1);
    } finally {
      if (oldOperator === undefined) delete process.env.LUX_OPERATOR_USER_IDS;
      else process.env.LUX_OPERATOR_USER_IDS = oldOperator;
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
