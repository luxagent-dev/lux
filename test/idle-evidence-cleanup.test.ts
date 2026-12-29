// Failures: a cron tick with nothing to clean up looks for expired evidence
// twice; a tick with more than one batch stops after the first; replay data or
// finished runs left by the first pass wait for another tick; a first pass that
// ran out of time counts as finished.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { digest } from "../src/secrets.ts";
import { dispatch, nextDispatchDue } from "../src/dispatch.ts";
import { deleteExpiredEvidence } from "../src/evidence-retention.ts";
import type { WorkerHost } from "../src/worker-host.ts";

test(
  "a quiet tick looks for expired evidence once",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const store = new PostgresStore("test:idle", pool);
    t.mock.method(console, "log", () => {});
    // Object storage that is empty and confirms every deletion.
    const storage = createServer(async (request, response) => {
      let body = "";
      for await (const part of request) body += part;
      const keys = [...body.matchAll(/<Key>([^<]+)<\/Key>/g)];
      response.writeHead(200, { "content-type": "application/xml" });
      response.end(
        request.method === "POST"
          ? `<DeleteResult>${keys.map(([key]) => `<Deleted>${key}</Deleted>`).join("")}</DeleteResult>`
          : "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
      );
    });
    await new Promise<void>((done) => storage.listen(0, "127.0.0.1", done));
    const { port } = storage.address() as { port: number };
    Object.assign(process.env, {
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "local-test",
      AWS_SECRET_ACCESS_KEY: "local-test",
      S3_BUCKET: "lux-test",
      AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${port}`,
    });
    const host: WorkerHost = {
      list: async () => [],
      get: async () => null,
      create: async () => assert.fail("Cleanup cannot start a worker"),
      destroy: async () => {},
    };
    const requests = t.mock.method(
      globalThis,
      "fetch",
      async () => new Response(null, { status: 503 }),
    );
    const query = pool.query.bind(pool);
    let searches = 0,
      delayMs = 0;
    t.mock.method(pool, "query", async (...args: Parameters<typeof query>) => {
      if (String(args[0]).includes("OVER(PARTITION BY e.owner")) {
        searches++;
        await new Promise((done) => setTimeout(done, delayMs));
      }
      return query(...args);
    });
    const tick = async (startWork = false) => {
      searches = 0;
      await dispatch(host, undefined, startWork);
      return searches;
    };
    const run = async (completedAt: string) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [store.owner, id, { id, state: "completed", completedAt }],
      );
      return id;
    };
    const evidence = (runId: string, count: number) =>
      pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,'evidence',id,jsonb_build_object('id',id,'runId',$2::text,
           'blob',jsonb_build_object('key',concat('evidence/',$4::text,'/',$2::text,'/',id,'.json')))
         FROM (SELECT gen_random_uuid() id FROM generate_series(1,$3)) items`,
        [store.owner, runId, count, digest(store.owner)],
      );
    const left = async (sql: string) =>
      Number((await query(sql)).rows[0].count);
    try {
      // Future routine reads must not wake an idle server. A delivery or
      // retry keeps its deadline even when a routine check comes due first.
      const before = await nextDispatchDue(null);
      await pool.query(`INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix,due_at)
        SELECT '__public_catalog__','org/project',i,'unknown','unknown','unknown',now()+i*interval '10 minutes' FROM generate_series(1,2) i`);
      assert.equal(await tick(true), 1);
      assert.equal(await nextDispatchDue(null), before);
      for (const reason of [
        "urgent=true",
        "attempts=1",
        "lease=gen_random_uuid()",
      ]) {
        const deadline = (
          await pool.query(
            `UPDATE lux_outcome_pulls SET ${reason} WHERE number=2 RETURNING due_at`,
          )
        ).rows[0].due_at;
        assert.equal(await nextDispatchDue(null), deadline.getTime());
        await pool.query(
          "UPDATE lux_outcome_pulls SET urgent=false,attempts=0,lease=NULL",
        );
      }
      await pool.query("UPDATE lux_outcome_pulls SET due_at=now()");
      assert.ok((await nextDispatchDue(null))! <= Date.now());
      await pool.query("DELETE FROM lux_outcome_pulls");
      await evidence(await run(new Date().toISOString()), 3);
      assert.equal(await tick(), 1, "Nothing has expired");

      // The first pass takes 20.
      const old = await run("2020-01-01T00:00:00Z");
      await evidence(old, 45);
      assert.equal(await tick(), 2);
      assert.equal(
        await left("SELECT count(*) FROM lux_records WHERE kind='evidence'"),
        3,
      );

      // A run with no evidence can still hold stored replies.
      const replay = await run("2020-01-01T00:00:00Z");
      await pool.query(
        "INSERT INTO lux_trace_secrets(owner,run_id,hash,value) VALUES($1,$2,'x','x')",
        [store.owner, replay],
      );
      assert.equal(await tick(), 2, "Replay data was removed");
      assert.equal(await left("SELECT count(*) FROM lux_trace_secrets"), 0);

      // Private excerpts expire without creating public pull work.
      await pool.query(
        "INSERT INTO lux_private_code(owner,finding_id,run_id,project_id,value) VALUES($1,$2,$3,$4,'fixture')",
        [store.owner, randomUUID(), replay, randomUUID()],
      );
      // A publication alone also makes the first sweep incomplete. The
      // expired link and its pull must disappear before the next poll.
      const source = await run("2020-01-01T00:00:00Z");
      const fix = await run(new Date().toISOString());
      const finding = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
        [store.owner, finding, { runId: source }],
      );
      await pool.query(
        `WITH pull AS (
        INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix)
        VALUES($1,'org/project',4,'unknown','lux','lux') RETURNING id)
        INSERT INTO lux_outcome_publications(owner,pull_id,run_id,finding_id,discovery_run_id,revision,commit_sha)
        SELECT $1,id,$2,$3,$4,1,$5 FROM pull`,
        [store.owner, fix, finding, source, "a".repeat(40)],
      );
      assert.equal(await tick(true), 2);
      assert.equal(await left("SELECT count(*) FROM lux_outcome_pulls"), 0);
      assert.equal(await left("SELECT count(*) FROM lux_private_code"), 0);

      // One tick checks storage for an old run and the next marks it clean.
      await run("2020-01-01T00:00:00Z");
      assert.deepEqual([await tick(), await tick(), await tick()], [1, 2, 1]);

      assert.equal(requests.mock.callCount(), 0);
      const late = { deleted: 0, finished: false };
      assert.deepEqual(await deleteExpiredEvidence(20, Date.now() - 1), late);
      delayMs = 60;
      assert.deepEqual(await deleteExpiredEvidence(20, Date.now() + 30), late);
    } finally {
      storage.close();
      await pool.end();
      await db.close();
    }
  },
);
