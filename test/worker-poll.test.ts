// Failures: a worker's poll loads the saved run or waits for the workspace lock
// only to say that it is alive; reading the run loads it twice; a command
// reaches the worker twice when a poll is repeated, out of order, or never; a
// poll reads another run's command; a stopped, expired, replaced or revoked
// worker is still marked alive or takes a command; a poll changes the workspace
// revision.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { workerAPI } from "../src/worker-api.ts";

test(
  "a waiting worker's poll does no extra database work",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    const { owner } = store;
    const start = async () => {
      const id = randomUUID();
      const token = randomBytes(32).toString("hex");
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [owner, id, { id, state: "paused", snapshot: {} }],
      );
      await pool.query(
        "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,state,expires_at) VALUES($1,$2,$3,'unused',$4,'active',now()+interval '10 minutes')",
        [
          id,
          owner,
          createHash("sha256").update(token).digest("hex"),
          randomUUID(),
        ],
      );
      return { id, token };
    };
    const call = async (
      run: { id: string; token: string },
      operation: string,
      args: unknown[] = [],
    ) => {
      const response = await workerAPI(
        new Request(`https://lux.test/api/worker/${operation}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${run.token}`,
          },
          body: JSON.stringify({
            runId: run.id,
            requestId: randomUUID(),
            method: "get",
            args,
          }),
        }),
        operation,
      );
      return (await response.json()).value;
    };
    const send = async (run: { id: string }, message: string, age: number) => {
      await pool.query(
        "INSERT INTO lux_commands(id,owner,run_id,command,message,created_at) VALUES($1,$2,$3,'message',$4,now()-$5*interval '1 second')",
        [randomUUID(), owner, run.id, message, age],
      );
    };
    const job = async (run: { id: string }) =>
      (
        await pool.query(
          "SELECT heartbeat_at,rpc_count FROM lux_jobs WHERE run_id=$1",
          [run.id],
        )
      ).rows[0];
    const refused = (work: Promise<unknown>) =>
      assert.rejects(work, { status: 401 });

    try {
      const run = await start();
      const other = await start();
      let statements: string[] = [];
      const query = pool.query.bind(pool);
      t.mock.method(pool, "query", (...args: Parameters<typeof query>) => {
        statements.push(String(args[0]));
        return query(...args);
      });
      const revision = async () =>
        (
          await query(
            "SELECT revision FROM lux_state_revisions WHERE owner=$1",
            [owner],
          )
        ).rows[0]?.revision;
      const before = await revision();

      // Someone else changes the workspace while the worker polls.
      const busy = await db.pool.connect();
      await busy.query("BEGIN");
      await busy.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        owner,
      ]);
      statements = [];
      const beat = await Promise.race([
        call(run, "heartbeat"),
        new Promise((resolve) => setTimeout(resolve, 3000, "waited")),
      ]).finally(async () => {
        await busy.query("ROLLBACK");
        busy.release();
      });
      assert.equal(beat, null, "The poll waited for the workspace lock.");
      assert.ok(statements.length <= 2, statements.join("\n"));
      assert.ok(
        !statements.some((sql) => /SELECT data FROM lux_records/.test(sql)),
      );
      assert.ok(Date.now() - Date.parse((await job(run)).heartbeat_at) < 10000);
      assert.equal((await job(run)).rpc_count, 1);

      statements = [];
      assert.equal((await call(run, "store", ["run", run.id])).id, run.id);
      assert.ok(statements.length <= 2, statements.join("\n"));
      await assert.rejects(call(run, "store", ["run", other.id]));

      // Each command reaches its own worker once, oldest first.
      await send(run, "second", 10);
      await send(run, "first", 20);
      await send(other, "other", 30);
      const first = await call(run, "heartbeat");
      assert.deepEqual(Object.keys(first).toSorted(), [
        "command",
        "id",
        "message",
      ]);
      assert.equal(first.message, "first");
      assert.equal((await call(run, "heartbeat")).message, "second");
      assert.equal(await call(run, "heartbeat"), null);
      assert.equal((await call(other, "heartbeat")).message, "other");
      // Both polls pick the same command before either has taken it.
      await send(run, "once", 0);
      const holder = await db.pool.connect();
      await holder.query("BEGIN");
      await holder.query(
        "SELECT 1 FROM lux_commands WHERE run_id=$1 FOR UPDATE",
        [run.id],
      );
      const polls = [call(run, "heartbeat"), call(run, "heartbeat")];
      const deadline = Date.now() + 10000;
      try {
        for (;;) {
          const { rows } = await db.pool.query(
            "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%UPDATE lux_commands%'",
          );
          if (rows[0].waiting >= 2) break;
          assert.ok(Date.now() < deadline, "The polls never competed.");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await holder.query("COMMIT");
        holder.release();
      }
      assert.deepEqual(
        (await Promise.all(polls)).filter(Boolean).map((next) => next.message),
        ["once"],
      );
      assert.equal(await revision(), before);

      // A worker that lost its place is told so and changes nothing.
      await send(run, "late", 0);
      const last = (await job(run)).heartbeat_at;
      await refused(call({ ...run, token: "wrong" }, "heartbeat"));
      for (const [lost, back] of [
        ["state='retiring'", "state='active'"],
        ["expires_at=now()", "expires_at=now()+interval '10 minutes'"],
      ]) {
        await query(`UPDATE lux_jobs SET ${lost} WHERE run_id=$1`, [run.id]);
        await refused(call(run, "heartbeat"));
        await query(`UPDATE lux_jobs SET ${back} WHERE run_id=$1`, [run.id]);
      }
      // It is replaced after the request is let in.
      const attempt = randomUUID();
      t.mock.method(
        pool,
        "query",
        async (...args: Parameters<typeof query>) => {
          const result = await (query(...args) as unknown as Promise<unknown>);
          if (String(args[0]).includes("rpc_count=rpc_count+1"))
            await query("UPDATE lux_jobs SET attempt_id=$2 WHERE run_id=$1", [
              run.id,
              attempt,
            ]);
          return result;
        },
      );
      await refused(call(run, "heartbeat"));
      assert.deepEqual(
        (
          await query(
            "SELECT message,state FROM lux_commands WHERE run_id=$1 AND state='pending'",
            [run.id],
          )
        ).rows,
        [{ message: "late", state: "pending" }],
      );
      assert.ok(last);
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
