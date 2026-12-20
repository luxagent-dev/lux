// Failures: a slow evidence upload holds the account lock and blocks unrelated
// writes for the same account; the upload holds a pooled connection idle in a
// transaction; evidence saved outside the lock is lost, unreadable, or saved
// under a different id than its object; a rejected or duplicate insert still
// uploads; the worker RPC path keeps uploading inside its transaction.
// PostgreSQL is real; S3 is a local synthetic endpoint that delays PUTs.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";
import { workerAPI } from "../src/worker-api.ts";
import { Runner } from "../src/runner.ts";
import { digest } from "../src/secrets.ts";
import { traceStep } from "../src/traces.ts";

const UPLOAD_DELAY_MS = 2000;

test(
  "a slow evidence upload does not block other writes for the same account",
  { timeout: 60000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    Object.assign(process.env, {
      AWS_REGION: "us-east-1",
      S3_BUCKET: "lux-test",
      AWS_ACCESS_KEY_ID: "local",
      AWS_SECRET_ACCESS_KEY: "local",
      AWS_EC2_METADATA_DISABLED: "true",
      LUX_CSRF_SECRET: "c".repeat(64),
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      APP_ORIGIN: "https://lux.test",
    });
    const objects = new Map<string, Buffer>();
    let delay = 0,
      puts = 0;
    let arrived: (() => void) | undefined;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://local");
      const key = decodeURIComponent(url.pathname).slice("/lux-test/".length);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      if (key.startsWith("evidence/__operations__/"))
        return req.method === "PUT"
          ? res.writeHead(200, { ETag: '"fixture"' }).end()
          : res.writeHead(404).end();
      if (req.method === "PUT") {
        puts++;
        arrived?.();
        if (delay) await new Promise((r) => setTimeout(r, delay));
        objects.set(key, Buffer.concat(chunks));
        return res.writeHead(200, { ETag: '"fixture"' }).end();
      }
      if (req.method === "GET" && objects.has(key)) {
        const body = objects.get(key)!;
        return res.writeHead(200, { "Content-Length": body.length }).end(body);
      }
      res
        .writeHead(404, { "Content-Type": "application/xml" })
        .end("<Error><Code>NoSuchKey</Code></Error>");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const pool = database();
    const userId = `user_${randomUUID()}`,
      owner = `clerk:${userId}`;
    const store = new PostgresStore(owner, pool);
    const receipt: Record<string, unknown> = {
      uploadDelayMs: UPLOAD_DELAY_MS,
    };
    try {
      const project = await store.insert(
        "project",
        projectSchema.parse({ name: "Upload", origin: "https://upload.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id, name: "Upload" }),
      );
      const run = await new Runner(store).startRun(agent.id);
      const token = randomBytes(32).toString("hex");
      await pool.query(
        "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,state,expires_at) VALUES($1,$2,$3,'unused',$4,'active',now()+interval '10 minutes')",
        [run.id, owner, digest(token), randomUUID()],
      );
      const evidence = (label: string) => ({
        runId: run.id,
        phase: "explore",
        kind: "http",
        contextId: run.id,
        action: { method: "GET", url: `https://upload.test/${label}` },
        observation: { body: `Saved body ${label}` },
      });
      const rename = async (name: string) => {
        const started = performance.now();
        const response = await hostedAPI(
          new Request(`https://lux.test/api/projects/${project.id}`, {
            method: "PATCH",
            body: JSON.stringify({ name }),
            headers: {
              origin: "https://lux.test",
              "x-lux-csrf": csrf(owner),
              "content-type": "application/json",
            },
          }),
          owner,
          undefined,
          new PostgresStore(owner, pool),
          { userId, email: "upload@example.test" },
        );
        assert.equal(response.status, 200, await response.text());
        return Math.round(performance.now() - started);
      };
      const idleInTransaction = async () =>
        Number(
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND state='idle in transaction' AND pid<>pg_backend_pid()",
            )
          ).rows[0].n,
        );
      // Starts a slow upload, waits until storage holds it, then times a
      // project rename for the same account while the upload is in flight.
      const duringUpload = async (
        label: string,
        insert: () => Promise<{ id: string }>,
      ) => {
        delay = UPLOAD_DELAY_MS;
        const held = new Promise<void>((r) => (arrived = r));
        const started = performance.now();
        let finishedAt = 0;
        const saved = insert().then((row) => {
          finishedAt = performance.now();
          return row;
        });
        await held;
        arrived = undefined;
        const idle = await idleInTransaction();
        const renameMs = await rename(`Renamed during ${label}`);
        const renamedAt = performance.now();
        const row = await saved;
        delay = 0;
        const result = {
          renameDuringUploadMs: renameMs,
          idleInTransactionDuringUpload: idle,
          uploadInsertMs: Math.round(finishedAt - started),
          renameFinishedBeforeUpload: renamedAt < finishedAt,
        };
        receipt[label] = result;
        assert(
          renameMs < UPLOAD_DELAY_MS / 2,
          `${label}: rename waited ${renameMs} ms for the upload`,
        );
        assert(result.renameFinishedBeforeUpload, `${label}: rename waited`);
        assert.equal(idle, 0, `${label}: a connection idled in a transaction`);
        const read = await store.get("evidence", row.id);
        assert.equal(read.observation.body, `Saved body ${label}`);
        assert(
          objects.has(`evidence/${digest(owner)}/${run.id}/${row.id}.json`),
          `${label}: object key does not match the saved evidence id`,
        );
        return row;
      };
      receipt.renameWithoutUploadMs = await rename("Baseline");

      await duringUpload("direct", () =>
        store.insert("evidence", evidence("direct") as never),
      );
      await duringUpload("worker", async () => {
        const response = await workerAPI(
          new Request("https://lux.test/api/worker/store", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              runId: run.id,
              requestId: randomUUID(),
              method: "insert",
              args: ["evidence", evidence("worker")],
            }),
          }),
          "store",
        );
        assert.equal(response.status, 200);
        return (await response.json()).value;
      });

      // A rejected insert and a repeated trace upload nothing.
      const before = puts;
      await assert.rejects(
        store.insert("evidence", {
          ...evidence("missing"),
          runId: randomUUID(),
        } as never),
        /not found/,
      );
      const trace = traceStep(run, "upload-test", {
        type: "evidence",
        name: "Trace",
        status: "completed",
        timing: "observed",
      });
      const first = await store.insert("evidence", {
        ...evidence("trace"),
        kind: "trace",
        trace,
      } as never);
      const again = await store.insert("evidence", {
        ...evidence("trace"),
        kind: "trace",
        trace,
      } as never);
      assert.equal(again.id, first.id);
      receipt.putsForRejectedAndRepeatedTrace = puts - before;
      assert.equal(puts - before, 1);
      receipt.result = "passed";
    } finally {
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/evidence-upload-lock.json",
        JSON.stringify(receipt, null, 2),
      );
      await pool.end();
      await db.close();
      server.close();
    }
  },
);
