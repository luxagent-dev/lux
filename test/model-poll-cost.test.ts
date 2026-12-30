// Failures: one model poll adds up the run's cost more than once, or looks up
// numbers that it doesn't use; a poll no longer stops a run that passed its
// limit; a finished turn with an unknown cost reaches the runner, with or
// without a limit; a new message no longer leaves room for the next turn.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import type { AgentsAPI } from "../src/provider.ts";
import { workerAPI } from "../src/worker-api.ts";

test(
  "a model poll adds up the run's cost once",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    const { owner } = store;
    const usage = { input_tokens: 1000, output_tokens: 100 };
    let sent = 0;
    // One run with ten finished turns of $0.10 each.
    const start = async (maxCostCents: number | undefined) => {
      const run = randomUUID();
      const token = randomBytes(32).toString("hex");
      const attempt = randomUUID();
      const turn = {
        id: "turn-10",
        status: "completed",
        usage: usage as typeof usage | null,
      };
      const api = {
        retrieve: async () => ({ id: run, status: "running", usage: null }),
        latestTurn: async () => turn,
        message: async () => ({ sent: ++sent }),
      } as unknown as AgentsAPI;
      await db.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          owner,
          run,
          {
            id: run,
            state: "running",
            phase: "explore",
            sessionId: run,
            deadline: Date.now() + 600000,
            snapshot: {
              project: { id: randomUUID() },
              agent: { maxCostCents },
            },
          },
        ],
      );
      await db.pool.query(
        "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,state,expires_at) VALUES($1,$2,$3,'unused',$4,'active',now()+interval '10 minutes')",
        [run, owner, createHash("sha256").update(token).digest("hex"), attempt],
      );
      await db.pool.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase) VALUES($1,$2,$3,$4,'explore')",
        [run, run, owner, attempt],
      );
      await db.pool.query(
        `INSERT INTO lux_reservations
          (attempt_id,run_id,owner,month,reserved_minutes,charged_minutes,settled_at,worker_estimated_usd_micros)
         VALUES($1,$2,$3,'2026-09-01',30,1,now(),0)`,
        [attempt, run, owner],
      );
      await db.pool.query(
        `INSERT INTO lux_model_usage
          (owner,run_id,attempt_id,session_id,turn_id,phase,model,state,estimated_usd_micros)
         SELECT $1,$2,$3,$2::uuid::text,'turn-'||n,'explore','test','estimated',100000 FROM generate_series(1,10) n`,
        [owner, run, attempt],
      );
      const call = async (method: string, ...args: unknown[]) =>
        (
          await (
            await workerAPI(
              new Request("https://lux.test/api/worker/provider", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({
                  runId: run,
                  requestId: randomUUID(),
                  method,
                  args: [run, ...args],
                }),
              }),
              "provider",
              api,
            )
          ).json()
        ).value;
      const state = async () => (await store.get("run", run)).state;
      return { turn, call, state };
    };

    try {
      const run = await start(1000);
      await run.call("retrieve");
      const statements: string[] = [];
      // oxlint-disable-next-line typescript/unbound-method -- Called with its own client below.
      const query = Client.prototype.query;
      t.mock.method(
        Client.prototype,
        "query",
        function (this: Client, ...args: unknown[]) {
          statements.push(String(args[0]));
          return Reflect.apply(query, this, args);
        },
      );
      const costReads = async (method: string) => {
        statements.length = 0;
        await run.call(method);
        return statements.filter((sql) =>
          /FROM lux_(model_usage|reservations)/.test(sql),
        );
      };
      for (const method of ["retrieve", "latestTurn"]) {
        const reads = await costReads(method);
        assert.equal(reads.length, 2, `${method}\n${reads.join("\n")}`);
      }
      t.mock.restoreAll();
      assert.equal((await run.call("latestTurn")).id, "turn-10");

      // $1.00 spent of $1.10: fine for a poll, too little for another turn.
      const close = await start(110);
      await close.call("retrieve");
      assert.equal((await close.call("latestTurn")).id, "turn-10");
      assert.equal(await close.state(), "running");
      await assert.rejects(close.call("message", "Go on."), {
        status: 409,
        message: "Projected cost limit reached. Cleanup is pending.",
      });
      assert.equal(sent, 0);
      assert.equal(await close.state(), "stopping");
      // $1.00 spent of $1.30: enough for two more turns of the largest size.
      const enough = await start(130);
      await enough.call("message", "Go on.");
      assert.equal(sent, 1);
      const short = await start(120);
      await assert.rejects(short.call("message", "Go on."), { status: 409 });

      // A poll stops a run that passed its limit. Reading the last turn prices
      // it by its tokens, so nine turns of $0.10 stay.
      for (const method of ["retrieve", "latestTurn"]) {
        const over = await start(90);
        await over.call(method);
        assert.equal(await over.state(), "stopping", method);
      }
      // The runner waits while the cost of a finished turn is unknown.
      for (const limit of [1000, undefined]) {
        const unknown = await start(limit);
        unknown.turn.id = "turn-11";
        unknown.turn.usage = null;
        assert.equal(await unknown.call("latestTurn"), null);
        assert.equal(await unknown.state(), "running");
      }
      const free = await start(undefined);
      assert.equal((await free.call("latestTurn")).id, "turn-10");
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
