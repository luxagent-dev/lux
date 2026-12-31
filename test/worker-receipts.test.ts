// Failures: a worker request opens a transaction and waits for the workspace
// lock only to note that it started; a repeated request acts twice, or two at
// once both act; an unfinished or refused request is run again; a worker that
// was replaced, stopped, expired or revoked while its request came in still
// acts; a worker that is being stopped leaves a note that nobody waits for.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import type { AgentsAPI } from "../src/provider.ts";
import { workerAPI } from "../src/worker-api.ts";

test(
  "a worker request notes that it started without the workspace lock",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    const { owner } = store;
    const run = randomUUID();
    const token = randomBytes(32).toString("hex");
    const attempt = randomUUID();
    let cancelled = 0;
    let cancel = async () => {};
    const api = {
      cancel: async () => {
        cancelled++;
        await cancel();
        return { cancelled };
      },
    } as unknown as AgentsAPI;
    const call = async (
      operation: string,
      method: string,
      args: unknown[],
      requestId: string = randomUUID(),
    ) => {
      const response = await workerAPI(
        new Request(`https://lux.test/api/worker/${operation}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ runId: run, requestId, method, args }),
        }),
        operation,
        api,
      );
      return (await response.json()).value;
    };
    const stop = (requestId?: string) =>
      call("provider", "cancel", ["session"], requestId);
    const receipts = async () =>
      (
        await db.pool.query(
          "SELECT request_id::text AS id,state FROM lux_rpc WHERE run_id=$1",
          [run],
        )
      ).rows;
    const job = (change: string) =>
      db.pool.query(`UPDATE lux_jobs SET ${change} WHERE run_id=$1`, [run]);
    const active = () =>
      job(
        `state='active',attempt_id='${attempt}',expires_at=now()+interval '10 minutes',connector_id=NULL,token_hash='${createHash("sha256").update(token).digest("hex")}'`,
      );

    try {
      await db.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          owner,
          run,
          {
            id: run,
            state: "running",
            phase: "explore",
            snapshot: { project: { id: randomUUID() }, agent: {} },
          },
        ],
      );
      await db.pool.query(
        "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,state,expires_at) VALUES($1,$2,'','unused',$3,'active',now())",
        [run, owner, attempt],
      );
      await active();
      await db.pool.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase) VALUES('session',$1,$2,$3,'explore')",
        [run, owner, attempt],
      );
      await stop();
      cancelled = 0;

      // Someone else changes the workspace meanwhile.
      const busy = await db.pool.connect();
      const statements: string[] = [];
      // oxlint-disable-next-line typescript/unbound-method -- Called with its own client below.
      const query = Client.prototype.query;
      let answer: unknown;
      try {
        await busy.query("BEGIN");
        await busy.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
          [owner],
        );
        t.mock.method(
          Client.prototype,
          "query",
          function (this: Client, ...args: unknown[]) {
            statements.push(String(args[0]));
            return Reflect.apply(query, this, args);
          },
        );
        answer = await Promise.race([
          stop(),
          new Promise((resolve) => setTimeout(resolve, 3000, "waited")),
        ]);
      } finally {
        t.mock.restoreAll();
        await busy.query("ROLLBACK");
        busy.release();
      }
      assert.deepEqual(answer, { cancelled: 1 });
      assert.ok(statements.length <= 5, statements.join("\n"));

      // The same request again gets the saved answer and acts once.
      const repeated = randomUUID();
      assert.deepEqual(await stop(repeated), { cancelled: 2 });
      assert.deepEqual(await stop(repeated), { cancelled: 2 });
      assert.equal(cancelled, 2);
      const noted = randomUUID();
      for (let index = 0; index < 2; index++)
        await call("store", "event", [run, "hello"], noted);
      assert.equal((await store.forRun("event", run)).length, 1);

      // Two at once: one acts, the other is told that the result is unknown.
      const together = randomUUID();
      cancel = () => new Promise((resolve) => setTimeout(resolve, 300));
      const both = await Promise.allSettled([stop(together), stop(together)]);
      cancel = async () => {};
      assert.equal(cancelled, 3);
      assert.equal(both.filter((r) => r.status === "fulfilled").length, 1);
      const [refusal] = both.flatMap((r) =>
        r.status === "rejected" ? [r.reason] : [],
      );
      assert.equal(refusal.status, 409);
      assert.match(refusal.message, /unknown result/);

      // A request that never finished, and one that was refused.
      const lost = randomUUID();
      await db.pool.query("INSERT INTO lux_rpc VALUES($1,$2,'started',NULL)", [
        run,
        lost,
      ]);
      await assert.rejects(stop(lost), /unknown result/);
      const refused = randomUUID();
      const wrong = () => call("store", "event", [randomUUID(), "x"], refused);
      await assert.rejects(wrong, { status: 403, message: "Wrong run." });
      await assert.rejects(wrong, { status: 403, message: "Wrong run." });
      assert.equal(cancelled, 3);
      const saved = await receipts();
      assert.equal(saved.find(({ id }) => id === refused)?.state, "rejected");

      // The worker loses its place after its request is let in.
      const afterEntry = (change: () => Promise<unknown>) => {
        const direct = pool.query.bind(pool);
        t.mock.method(
          pool,
          "query",
          async (...args: Parameters<typeof direct>) => {
            const result = await (direct(
              ...args,
            ) as unknown as Promise<unknown>);
            if (String(args[0]).includes("rpc_count=rpc_count+1"))
              await change();
            return result;
          },
        );
      };
      const connector = randomUUID();
      await db.pool.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Company','local:owner')",
        [owner],
      );
      await db.pool.query(
        "INSERT INTO lux_connectors(id,owner,name,origins,image,capacity,token_hash,revoked_at) VALUES($1,$2,'Old','{}','x',1,'x',now())",
        [connector, owner],
      );
      for (const change of [
        "state='retiring'",
        "token_hash=''",
        "expires_at=now()",
        `attempt_id='${randomUUID()}'`,
        `connector_id='${connector}'`,
      ]) {
        afterEntry(() => job(change));
        await assert.rejects(stop(), { status: 401 }, change);
        t.mock.restoreAll();
        await active();
      }
      // It is being stopped right now. The request waits for the outcome.
      const stopping = await db.pool.connect();
      let stopped: Promise<unknown> | undefined;
      try {
        afterEntry(async () => {
          await stopping.query("BEGIN");
          await stopping.query(
            "UPDATE lux_jobs SET state='retired',token_hash='' WHERE run_id=$1",
            [run],
          );
          stopped = new Promise((resolve) => setTimeout(resolve, 300)).then(
            () => stopping.query("COMMIT"),
          );
        });
        await assert.rejects(stop(), { status: 401 });
      } finally {
        t.mock.restoreAll();
        // The worker can hear of the commit before this connection does.
        await stopped;
        stopping.release(true);
      }
      assert.equal(cancelled, 3);
      assert.deepEqual(await receipts(), saved);
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
