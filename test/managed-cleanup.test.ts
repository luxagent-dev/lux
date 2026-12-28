// Saved billing fixtures retain their original model and rates after default changes.
import { modelPrice } from "../src/models.ts";
const MODEL = "gpt-6-luna";
const MODEL_PRICE = modelPrice(MODEL);
// Failure cases: deletion removes delayed usage, a failed read or cancellation
// permits deletion, cleanup starts new work, or repeated settlement charges twice.
// Concurrent checks may hold another database's dispatcher lock. Cleanup must
// still run in its own database; separate schemas do not isolate advisory locks.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { S3Client } from "@aws-sdk/client-s3";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";
import { dispatch } from "../src/dispatch.ts";
import type { WorkerHost } from "../src/worker-host.ts";

test(
  "managed cleanup keeps delayed usage until it can settle and refund once",
  {
    skip: !process.env.LUX_TEST_DATABASE_URL,
  },
  async (t) => {
    const previous = { ...process.env };
    const testDatabase = `lux_test_cleanup_${randomUUID().replaceAll("-", "")}`;
    const competingDatabase = `${testDatabase}_lock`;
    assert.match(
      new URL(process.env.LUX_TEST_DATABASE_URL!).pathname,
      /^\/lux_test_[a-z0-9_]+$/,
    );
    const admin = new Pool({
      connectionString: process.env.LUX_TEST_DATABASE_URL,
    });
    await admin.query(`CREATE DATABASE ${competingDatabase}`);
    const competingURL = new URL(process.env.LUX_TEST_DATABASE_URL!);
    competingURL.pathname = "/" + competingDatabase;
    competingURL.searchParams.delete("options");
    const competingPool = new Pool({
      connectionString: competingURL.toString(),
    });
    const competing = await competingPool.connect();
    await competing.query(
      "SELECT pg_advisory_lock(hashtextextended('lux-dispatch',0))",
    );
    await admin.query(`CREATE DATABASE ${testDatabase}`);
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    url.pathname = "/" + testDatabase;
    url.searchParams.delete("options");
    Object.assign(process.env, {
      DATABASE_URL: url.toString(),
      LUX_RUNTIME: "hosted",
      OPENAI_API_KEY: "sk-managed-cleanup-test",
      METRONOME_API_TOKEN: "test",
      LUX_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
      S3_BUCKET: "test",
      AWS_REGION: "us-east-1",
    });
    const pool = database();
    const store = new PostgresStore(`clerk:cleanup-${randomUUID()}`, pool);
    const runId = randomUUID();
    const sessionId = `managed_${randomUUID()}`;
    const attempt = randomUUID();
    let mode: "missing" | "read-failed" | "cancel-failed" | "final" = "missing";
    let deleted = false;
    let deletes = 0;
    let deliveries = 0;
    t.mock.method(S3Client.prototype, "send", async () => ({}));
    t.mock.method(
      globalThis,
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url === "https://api.metronome.com/v1/ingest") {
          deliveries += (await request.json()).length;
          return Response.json({});
        }
        assert.equal(new URL(request.url).origin, "https://api.openai.com");
        if (request.method === "POST") {
          assert(request.url.endsWith("/events"));
          assert.deepEqual((await request.json()).events, [
            { type: "agent.session.input.cancel" },
          ]);
          if (mode === "cancel-failed")
            return Response.json(
              { error: { message: "Cancellation unavailable" } },
              { status: 503 },
            );
          return Response.json({ object: "list", data: [] });
        }
        if (request.method === "DELETE") {
          deletes++;
          assert.equal(
            mode,
            "final",
            "Do not delete the source of delayed usage",
          );
          const saved = (
            await store.query(
              "SELECT state FROM lux_model_usage WHERE session_id=$1 AND turn_id='__session__'",
              [sessionId],
            )
          ).rows[0];
          assert.equal(
            saved?.state,
            "estimated",
            "Save final usage before deletion",
          );
          deleted = true;
          return new Response(null, { status: 204 });
        }
        if (deleted)
          return Response.json(
            { error: { message: "Session removed" } },
            { status: 404 },
          );
        if (request.url.includes("/items?") || request.url.includes("/turns?"))
          return Response.json({ object: "list", data: [], has_more: false });
        if (mode === "read-failed")
          return Response.json(
            { error: { message: "Usage unavailable" } },
            { status: 503 },
          );
        return Response.json({
          id: sessionId,
          status: "idle",
          metadata: { lux_run: runId },
          usage:
            mode === "final"
              ? { input_tokens: 100, output_tokens: 20, total_tokens: 120 }
              : null,
        });
      },
    );
    const host: WorkerHost = {
      list: async () => [],
      get: async () => null,
      create: async () => assert.fail("Cleanup cannot start a worker"),
      destroy: async () => assert.fail("The worker is already removed"),
    };
    try {
      await migrate(pool);
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          store.owner,
          runId,
          {
            id: runId,
            agentId: randomUUID(),
            state: "stopped",
            phase: "explore",
            model: MODEL,
            sessionId,
            explorerSessionId: sessionId,
            verifierSessionIds: [],
            sessionCreating: false,
            createdAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            billing: {
              mode: "prepaid",
              modelPayer: "customer",
              markupPercent: 30,
              budgetIncludesMarkup: true,
              usageVersion: 3,
              modelPrice: MODEL_PRICE,
            },
            snapshot: {
              agent: { maxCostCents: 100, maxMinutes: 1, mode: "first" },
              project: {},
            },
          },
        ],
      );
      await store.query(
        "INSERT INTO lux_prepaid_accounts(owner,metronome_customer_id,available_usd_micros) VALUES($1,$2,0)",
        [store.owner, randomUUID()],
      );
      await store.query(
        "INSERT INTO lux_prepaid_reservations(owner,run_id,reserved_usd_micros) VALUES($1,$2,1000000)",
        [store.owner, runId],
      );
      await store.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase) VALUES($1,$2,$3,$4,'explore')",
        [sessionId, runId, store.owner, attempt],
      );
      await store.query(
        "INSERT INTO lux_jobs(run_id,owner,attempt_id,token_hash,token_box,state,machine_id,started_at,expires_at) VALUES($1,$2,$3,'test','test','retiring','removed',now()-interval '1 minute',now())",
        [runId, store.owner, attempt],
      );
      await store.query(
        "INSERT INTO lux_reservations(run_id,owner,attempt_id,month,reserved_minutes,charged_minutes,settled_at,worker_nanos_per_second,worker_estimated_usd_micros) VALUES($1,$2,$3,date_trunc('month',now()),1,1,now(),0,0)",
        [runId, store.owner, attempt],
      );
      // A pending resource must not delay cancellation of the next session.
      const first = randomUUID();
      const { billing } = await store.get("run", runId);
      await store.update("run", runId, {
        sessionId: first,
        billing: undefined,
      });
      const api = new AnthropicAgentsAPI("synthetic");
      const cancelled: string[] = [];
      const removed: string[] = [];
      t.mock.method(api, "cancel", async (id: string) => {
        cancelled.push(id);
        if (id === sessionId) throw new Error("Still stopping");
      });
      t.mock.method(api, "retrieve", async () => ({
        id: first,
        status: "idle",
      }));
      api.delete = async (id) => {
        removed.push(id);
      };
      api.resources = {
        remember: async () => {},
        pending: async () => [],
        closed: async () => {},
      };
      let attempts = 0;
      api.cleanupAttempt = async () => {
        attempts++;
        if (attempts === 1) throw new Error("Cleanup pending");
      };
      await dispatch(host, api, false);
      assert.deepEqual(cancelled, [first, sessionId]);
      assert.deepEqual(removed, []);
      assert.equal(attempts, 1);
      await dispatch(host, api, false);
      assert.equal(attempts, 2);
      const retired = await store.query(
        "DELETE FROM lux_sessions WHERE run_id=$1 AND session_id=$2 RETURNING closed",
        [runId, first],
      );
      assert.equal(retired.rows[0]?.closed, true);
      await store.update("run", runId, { sessionId, billing });

      const failures = [];
      for (const failure of [
        "missing",
        "read-failed",
        "cancel-failed",
      ] as const) {
        mode = failure;
        await dispatch(host, undefined, false);
        assert.equal(deletes, 0);
        assert.equal(
          (
            await store.query(
              "SELECT closed FROM lux_sessions WHERE session_id=$1",
              [sessionId],
            )
          ).rows[0].closed,
          false,
        );
        const reservation = (
          await store.query(
            "SELECT settled_at FROM lux_prepaid_reservations WHERE run_id=$1",
            [runId],
          )
        ).rows[0];
        assert.equal(reservation.settled_at, null);
        failures.push(failure);
      }
      mode = "final";
      await dispatch(host, undefined, false);
      await dispatch(host, undefined, false);
      assert.equal(deletes, 1);
      assert.equal(deliveries, 1);
      const receipt = (
        await store.query(
          "SELECT charged_usd_micros,settled_at FROM lux_prepaid_reservations WHERE run_id=$1",
          [runId],
        )
      ).rows[0];
      assert.equal(Number(receipt.charged_usd_micros), 26);
      assert(receipt.settled_at);
      assert.equal(
        Number(
          (
            await store.query(
              "SELECT available_usd_micros FROM lux_prepaid_accounts WHERE owner=$1",
              [store.owner],
            )
          ).rows[0].available_usd_micros,
        ),
        999974,
      );
      await mkdir("test-results/managed-cleanup", { recursive: true });
      await writeFile(
        "test-results/managed-cleanup/receipt.json",
        JSON.stringify(
          {
            passed: true,
            databaseIsolation: "separate_database",
            competingDispatcherLocked: true,
            failures,
            deletes,
            deliveries,
            refundedMicros: 999974,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP DATABASE ${testDatabase}`);
      await competing.query(
        "SELECT pg_advisory_unlock(hashtextextended('lux-dispatch',0))",
      );
      competing.release();
      await competingPool.end();
      await admin.query(`DROP DATABASE ${competingDatabase}`);
      await admin.end();
      for (const name of Object.keys(process.env))
        if (!(name in previous)) delete process.env[name];
      Object.assign(process.env, previous);
    }
  },
);
