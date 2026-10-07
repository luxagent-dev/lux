import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import { database, PostgresStore } from "../src/postgres.ts";
import { enqueue, continueRun, usageLedger } from "../src/hosted-runs.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { workerAPI } from "../src/worker-api.ts";
import { seal, unseal } from "../src/secrets.ts";
import {
  agentSchema,
  projectSchema,
  continuationSchema,
} from "../src/domain.ts";
import { runLimits } from "../src/run-limits.ts";
import { settleReservation } from "../src/account-allowances.ts";
import { Runner } from "../src/runner.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { WORKER_PROTOCOL } from "../src/worker-protocol.ts";

test("continuation rejects invalid allowances", () => {
  const body = {
    requestId: randomUUID(),
    expectedContinuation: 0,
    additionalActions: 10,
    additionalMinutes: 5,
  };
  for (const patch of [
    { additionalActions: 0 },
    { additionalActions: 1001 },
    { additionalMinutes: 1441 },
    { additionalMinutes: 1.5 },
    { expectedContinuation: -1 },
    { scope: "/*" },
  ])
    assert.throws(() => continuationSchema.parse({ ...body, ...patch }));
});

test(
  "continuation preserves progress, reserves once, replaces the worker and enforces all admission gates",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url });
    const schema = `continuation_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    for (const key of [
      "APP_ORIGIN",
      "LUX_CSRF_SECRET",
      "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
      "CLERK_SECRET_KEY",
      "CLERK_WEBHOOK_SIGNING_SECRET",
      "CRON_SECRET",
      "FLY_APP",
      "FLY_API_TOKEN",
      "FLY_IMAGE",
      "S3_BUCKET",
      "AWS_REGION",
    ])
      process.env[key] = "test";
    process.env.APP_ORIGIN = "https://lux.test";
    process.env.LUX_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    const pool = database();
    const store = new PostgresStore("clerk:continuation");
    try {
      for (const file of (
        await readdir(new URL("../migrations/", import.meta.url))
      )
        .filter((f) => f.endsWith(".sql"))
        .sort())
        await pool.query(
          await readFile(
            new URL(`../migrations/${file}`, import.meta.url),
            "utf8",
          ),
        );
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [store.owner, seal("sk-test-continuation", `${store.owner}:openai`)],
      );
      const project = await store.insert(
        "project",
        projectSchema.parse({
          name: "Continue",
          origin: "https://example.com",
        }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          name: "Original scope",
          task: "Test the saved scope.",
          maxActions: 1000,
          maxMinutes: 2,
          rules: [{ path: "/*", methods: ["GET"] }],
        }),
      );
      const run = await enqueue(store, agent.id);
      const oldJob = (
        await store.query("SELECT * FROM lux_jobs WHERE run_id=$1", [run.id])
      ).rows[0];
      const oldToken = unseal(oldJob.token_box, run.id);
      await store.update("run", run.id, {
        state: "stopped",
        actions: 1000,
        toolCalls: 4000,
        stopReason: "Run limit reached",
        sessionId: "old-session",
        explorerSessionId: "old-session",
      });
      await store.query(
        "UPDATE lux_jobs SET state='retired',machine_id='old-worker',started_at=now()-interval '2 minutes',compute_stopped_at=now() WHERE run_id=$1",
        [run.id],
      );
      await settleReservation(store, run.id, oldJob.attempt_id);
      await store.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,closed) VALUES('old-session',$1,$2,true)",
        [run.id, store.owner],
      );
      const pendingRequest = randomUUID();
      await store.query("INSERT INTO lux_rpc VALUES($1,$2,'started',NULL)", [
        run.id,
        pendingRequest,
      ]);
      // A lost control response is not an unknown product write. Actual tool
      // writes and model creation must still prevent a new worker allocation.
      await store.beginCall(run.id, "explore:old-session", "unfinished-write");
      await assert.rejects(
        continueRun(store, run.id, {
          requestId: randomUUID(),
          expectedContinuation: 0,
          additionalActions: 20,
          additionalMinutes: 5,
        }),
        /tool call has an unknown result/,
      );
      await store.finishCall(
        run.id,
        "explore:old-session",
        "unfinished-write",
        { success: false, error: "No operation performed" },
      );
      const coverage = await store.insert("coverage", {
        runId: run.id,
        key: "unfinished",
        description: "Saved work",
        status: "planned",
        evidenceIds: [],
      });
      const body = {
        requestId: randomUUID(),
        expectedContinuation: 0,
        additionalActions: 20,
        additionalMinutes: 5,
      };
      const initialUsage = await usageLedger(store);
      async function unchanged() {
        assert.equal(
          (await usageLedger(store)).reservedMinutes,
          initialUsage.reservedMinutes,
        );
        assert.equal((await store.get("run", run.id)).state, "stopped");
      }
      for (const patch of [
        { uncertainWrite: true },
        { sessionCreating: true },
      ]) {
        await store.update("run", run.id, patch);
        await assert.rejects(continueRun(store, run.id, body), /unknown/);
        await store.update("run", run.id, {
          uncertainWrite: false,
          sessionCreating: false,
        });
        await unchanged();
      }
      await store.query(
        "UPDATE lux_jobs SET state='retiring' WHERE run_id=$1",
        [run.id],
      );
      await assert.rejects(continueRun(store, run.id, body), /worker removal/);
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        run.id,
      ]);
      await store.query("UPDATE lux_sessions SET closed=false");
      await assert.rejects(continueRun(store, run.id, body), /session cleanup/);
      await store.query("UPDATE lux_sessions SET closed=true");
      await store.beginCall(run.id, "explore:old-session", "unknown");
      await assert.rejects(continueRun(store, run.id, body), /unknown result/);
      await store.finishCall(run.id, "explore:old-session", "unknown", {
        success: false,
        error: "No operation performed",
      });
      const resource = await store.insert("resource", {
        runId: run.id,
        phase: "explore",
        identity: "test",
        contextId: randomUUID(),
        label: "Old resource",
        method: "DELETE",
        url: "/record",
        verifyUrl: "/record",
        absentStatus: 404,
        state: "failed",
      });
      await assert.rejects(
        continueRun(store, run.id, body),
        /Resource cleanup/,
      );
      await store.update("resource", resource.id, { state: "complete" });
      await store.query(
        "UPDATE lux_limits SET monthly_minutes=$2 WHERE owner=$1",
        [store.owner, initialUsage.usedMinutes + 14],
      );
      await assert.rejects(
        continueRun(store, run.id, body),
        /insufficient minutes/,
      );
      await unchanged();
      await store.query(
        "UPDATE lux_limits SET monthly_minutes=300 WHERE owner=$1",
        [store.owner],
      );
      process.env.LUX_MONTHLY_MINUTES = String(initialUsage.usedMinutes + 14);
      await assert.rejects(
        continueRun(store, run.id, body),
        /platform has insufficient/,
      );
      delete process.env.LUX_MONTHLY_MINUTES;
      await unchanged();
      const other = await enqueue(store, agent.id);
      await assert.rejects(continueRun(store, run.id, body), /overlaps/);
      await store.update("run", other.id, { state: "stopped" });
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        other.id,
      ]);
      const before = await usageLedger(store);
      const denied = new Request(
        `http://lux.test/api/v1/runs/${run.id}/continue`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      await assert.rejects(
        hostedAPI(denied, store.owner, {
          owner: store.owner,
          scopes: ["write"],
        } as never),
        /does not permit/,
      );
      await assert.rejects(
        continueRun(new PostgresStore("clerk:other"), run.id, body),
        /not found/,
      );
      const request = () =>
        new Request(`http://lux.test/api/v1/runs/${run.id}/continue`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const access = { owner: store.owner, scopes: ["run"] } as never;
      const [a, b] = await Promise.all([
        hostedAPI(request(), store.owner, access),
        hostedAPI(request(), store.owner, access),
      ]);
      assert.equal(a.status, 201);
      assert.deepEqual(await a.json(), await b.json());
      process.env.APP_ORIGIN = "https://lux.test";
      const replay = await callCustomerTool(
        "lux_post_runs_by_id_continue",
        { id: run.id, body, idempotencyKey: randomUUID() },
        access,
      );
      assert(!replay.isError, JSON.stringify(replay));
      const continued = await store.get("run", run.id);
      assert.equal(
        (await usageLedger(store)).reservedMinutes,
        before.reservedMinutes + 15,
      );
      assert.equal(continued.id, run.id);
      assert.equal(continued.actions, 1000);
      assert.deepEqual(continued.snapshot, run.snapshot);
      assert.deepEqual(await store.get("coverage", coverage.id), coverage);
      assert.equal(continued.sessionId, undefined);
      assert.equal(continued.continuation?.number, 1);
      assert.equal(
        (
          await store.query(
            "SELECT state FROM lux_rpc WHERE run_id=$1 AND request_id=$2",
            [run.id, pendingRequest],
          )
        ).rows[0].state,
        "started",
        "Keep the lost control response for audit; never replay it.",
      );
      assert.equal(runLimits(continued).actionLimit, 1020);
      assert.equal(runLimits(continued).toolCallLimit, 4080);
      const input = JSON.parse(await new Runner(store).sessionInput(continued));
      assert.equal(input.coverage[0].id, coverage.id);
      assert.match(input.instruction, /fresh identity/);
      const job = (
        await store.query("SELECT * FROM lux_jobs WHERE run_id=$1", [run.id])
      ).rows[0];
      assert.equal(job.state, "queued");
      assert.equal(job.machine_id, null);
      assert.notEqual(job.attempt_id, oldJob.attempt_id);
      assert.notEqual(job.token_hash, oldJob.token_hash);
      await assert.rejects(
        continueRun(store, run.id, { ...body, additionalActions: 21 }),
        /different inputs/,
      );
      await assert.rejects(
        continueRun(store, run.id, { ...body, requestId: randomUUID() }),
        /Only a stopped/,
      );
      await store.query("UPDATE lux_jobs SET state='active' WHERE run_id=$1", [
        run.id,
      ]);
      const rpc = (
        token: string,
        operation: string,
        args: unknown[],
        method = "get",
      ) =>
        workerAPI(
          new Request(`http://lux.test/api/worker/${operation}`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              runId: run.id,
              requestId: randomUUID(),
              method,
              args,
            }),
          }),
          operation,
        );
      await assert.rejects(
        rpc(oldToken, "bootstrap", [
          WORKER_PROTOCOL,
          "verify-fix-v1",
          "continue-run-v1",
        ]),
        /authorization/,
      );
      const token = unseal(job.token_box, run.id);
      await assert.rejects(
        rpc(token, "bootstrap", [WORKER_PROTOCOL, "verify-fix-v1"]),
        /does not support run continuation/,
      );
      assert.equal(
        (
          await rpc(token, "bootstrap", [
            WORKER_PROTOCOL,
            "verify-fix-v1",
            "continue-run-v1",
          ])
        ).status,
        200,
      );
      await store.update("run", run.id, { state: "running" });
      await Promise.all(
        Array.from({ length: 20 }, () => store.reserveAction(run.id, false)),
      );
      assert.equal((await store.get("run", run.id)).actions, 1020);
      await assert.rejects(store.reserveAction(run.id, false), /limit/);
      await assert.rejects(
        rpc(token, "store", [run.id, false], "reserveAction"),
        /limit/,
      );
      assert.equal(
        (
          await store.query(
            "SELECT count(*)::int AS count FROM lux_rpc WHERE run_id=$1 AND state='rejected'",
            [run.id],
          )
        ).rows[0].count,
        1,
        "A denied action has a known result and must not prevent continuation",
      );
      const stoppedAttempt = randomUUID();
      await store.update("run", run.id, {
        state: "stopping",
        sessionAttempt: stoppedAttempt,
        sessionCreating: true,
      });
      await assert.rejects(
        rpc(token, "provider", [run.id, stoppedAttempt], "create"),
        /Run is not active/,
      );
      assert.equal((await store.get("run", run.id)).sessionCreating, false);
      assert.equal((await store.get("run", run.id)).state, "stopping");
      assert.equal(
        (
          await store.query(
            "SELECT 1 FROM lux_session_attempts WHERE run_id=$1 AND attempt_id=$2",
            [run.id, stoppedAttempt],
          )
        ).rowCount,
        0,
      );
      assert.equal(
        (
          await store.query(
            "SELECT 1 FROM lux_rpc WHERE run_id=$1 AND state='started'",
            [run.id],
          )
        ).rowCount,
        1,
        "The old transport receipt remains; all new rejected operations have known results.",
      );
      await store.update("run", run.id, {
        state: "blocked",
        error: "A known activity link failed",
      });
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        run.id,
      ]);
      await assert.rejects(
        continueRun(store, run.id, { ...body, requestId: randomUUID() }),
        /already continued/,
      );
      const candidate = await store.insert("finding", {
        runId: run.id,
        projectId: project.id,
        title: "Pending verification",
        surface: "/",
        method: "GET",
        severity: "medium",
        expected: "Successful response",
        actual: "Failed response",
        basis: "The assigned page must load",
        steps: "Open the assigned page",
        evidenceIds: [],
        assertion: { field: "status", operator: "equals", value: 200 },
        status: "candidate",
        fingerprint: "continuation-candidate",
      });
      await store.update("run", run.id, { candidateId: candidate.id });
      const next = {
        ...body,
        requestId: randomUUID(),
        expectedContinuation: 1,
      };
      const result = await Promise.allSettled([
        continueRun(store, run.id, next),
        continueRun(store, run.id, { ...next, requestId: randomUUID() }),
      ]);
      assert.equal(result.filter((r) => r.status === "fulfilled").length, 1);
      const verifying = await store.get("run", run.id);
      assert.equal(verifying.error, undefined);
      assert.equal(
        verifying.snapshot.agent.maxCostCents,
        run.snapshot.agent.maxCostCents,
      );
      assert.equal(verifying.phase, "verify");
      assert.equal(verifying.candidateId, candidate.id);
      const verificationInput = JSON.parse(
        await new Runner(store).sessionInput(verifying),
      );
      assert.equal(verificationInput.candidate.id, candidate.id);
      assert.equal(verificationInput.allowance.actionLimit, 1040);
      assert.match(verificationInput.instruction, /fresh identity/);
      // An authenticated heartbeat waiting for the account lock must not cross attempts.
      let delayedHeartbeat!: Promise<void>;
      await store.update("run", run.id, { state: "stopped" });
      await store.query("UPDATE lux_jobs SET state='active' WHERE run_id=$1", [
        run.id,
      ]);
      await store.transaction(async () => {
        const currentJob = (
          await store.query("SELECT * FROM lux_jobs WHERE run_id=$1", [run.id])
        ).rows[0];
        delayedHeartbeat = assert.rejects(
          rpc(unseal(currentJob.token_box, run.id), "heartbeat", []),
          /authorization/,
        );
        const deadline = Date.now() + 3000;
        while (
          (
            await store.query(
              "SELECT rpc_count FROM lux_jobs WHERE run_id=$1",
              [run.id],
            )
          ).rows[0].rpc_count === currentJob.rpc_count
        ) {
          assert(
            Date.now() < deadline,
            "Heartbeat did not reach authorization",
          );
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await store.query(
          "UPDATE lux_jobs SET state='retired' WHERE run_id=$1",
          [run.id],
        );
        await continueRun(store, run.id, {
          ...body,
          requestId: randomUUID(),
          expectedContinuation: 2,
        });
      });
      await delayedHeartbeat;
      assert.equal((await store.get("run", run.id)).continuation?.number, 3);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
