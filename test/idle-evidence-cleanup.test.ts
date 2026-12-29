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
import { dispatch } from "../src/dispatch.ts";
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
    const tick = async () => {
      searches = 0;
      await dispatch(host, undefined, false);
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

      // One tick checks storage for an old run and the next marks it clean.
      await run("2020-01-01T00:00:00Z");
      assert.deepEqual([await tick(), await tick(), await tick()], [1, 2, 1]);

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
