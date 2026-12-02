// Public admission and real PostgreSQL; synthetic provider and compute only.
// Covers unavailable execution, saved snapshots, launch reconciliation, stop,
// continuation, zero local compute cost, and no hosted fallback.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { dispatch } from "../src/dispatch.ts";
import { command, continueRun } from "../src/hosted-runs.ts";
import { runCost } from "../src/costs.ts";
import type { WorkerHost, WorkerMachine } from "../src/worker-host.ts";
import { mcpOperations } from "../src/customer-mcp.ts";

test(
  "local execution uses one worker, retains Luna, and never falls back",
  {
    skip: !process.env.LUX_TEST_DATABASE_URL,
  },
  async (t) => {
    const previous = { ...process.env };
    const admin = new Pool({
      connectionString: process.env.LUX_TEST_DATABASE_URL,
    });
    const schema = `execution_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.toString(),
      APP_ORIGIN: "https://lux.test",
      LUX_RUNTIME: "hosted",
      LUX_BILLING_MODE: "",
      LUX_MONTHLY_MINUTES: "1000",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    for (const name of [
      "LUX_CSRF_SECRET",
      "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
      "CLERK_SECRET_KEY",
      "CLERK_WEBHOOK_SIGNING_SECRET",
      "CRON_SECRET",
      "S3_BUCKET",
      "AWS_REGION",
    ])
      process.env[name] = "execution-test";
    const pool = database();
    const store = new PostgresStore(`clerk:execution-${randomUUID()}`);
    let creates = 0,
      destroys = 0;
    let machine: WorkerMachine | undefined;
    const host: WorkerHost = {
      async list() {
        return machine ? [machine] : [];
      },
      async get(id) {
        return machine?.id === id ? machine : null;
      },
      async create(runId, attempt) {
        creates++;
        machine = {
          id: "a".repeat(64),
          name: "synthetic-local",
          state: "started",
          config: { metadata: { lux_run: runId, lux_attempt: attempt } },
        };
        // The container exists but its creation response was lost.
        throw new Error("Synthetic lost response");
      },
      async destroy() {
        destroys++;
        machine = undefined;
      },
    };
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        if (
          request.method === "GET" &&
          /^https:\/\/api\.openai\.com\/v1\/models(?:\/|$)/.test(request.url)
        )
          return Response.json({
            id: request.url.split("/").at(-1),
            object: "model",
          });
        throw new Error(
          `Unexpected external request: ${request.method} ${request.url}`,
        );
      },
    );
    const access = {
      id: "execution-test",
      owner: store.owner,
      scopes: ["read", "write", "run", "credentials", "cleanup"],
    };
    const api = async (path: string, method = "GET", body?: unknown) => {
      const response = await hostedAPI(
        new Request(`https://lux.test/api/v1${path}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        store.owner,
        access,
      );
      assert(response.ok);
      return response.json();
    };
    try {
      await migrate(pool);
      await api("/account/openai-key", "PUT", { apiKey: "sk-execution-test" });
      const project = await api("/projects", "POST", {
        origin: "https://example.com",
      });
      const localAgent = {
        projectId: project.id,
        model: "gpt-6-luna",
        execution: "local_worker",
        maxMinutes: 1,
        maxActions: 5,
        maxCostCents: 100,
      };
      assert.deepEqual((await api("/state")).availableExecutions, [
        "openai_hosted",
      ]);
      await assert.rejects(
        api("/agents", "POST", localAgent),
        /Hosted sandbox/,
      );
      const hostedAgent = await api("/agents", "POST", {
        ...localAgent,
        execution: "openai_hosted",
      });
      for (const method of ["PUT", "PATCH"])
        await assert.rejects(
          api(
            `/agents/${hostedAgent.id}`,
            method,
            method === "PUT" ? localAgent : { execution: "local_worker" },
          ),
          /Hosted sandbox/,
        );
      await assert.rejects(
        api(`/agents/${hostedAgent.id}/copy`, "POST", {
          execution: "local_worker",
        }),
        /Hosted sandbox/,
      );
      for (const method of ["PUT", "PATCH"])
        await assert.rejects(
          api("/account/launch-defaults", method, {
            execution: "local_worker",
          }),
          /Hosted sandbox/,
        );
      await assert.rejects(
        api("/setup", "POST", {
          project: { origin: "https://unavailable.example.com" },
          agent: { execution: "local_worker" },
        }),
        /Hosted sandbox/,
      );
      assert.equal((await store.list("agent")).length, 1);
      assert.equal((await store.list("project")).length, 1);
      assert.equal(
        (await store.get("agent", hostedAgent.id)).execution,
        "openai_hosted",
      );
      assert.deepEqual(await api("/account/launch-defaults"), {});
      // A pre-existing saved choice remains explicit; neither reads nor starts
      // silently change it to paid hosted execution.
      const agent = await store.update("agent", hostedAgent.id, {
        execution: "local_worker",
      });
      const operation = mcpOperations.find(
        (op) => op.method === "PUT" && op.path === "/agents/{id}",
      )!;
      assert(
        JSON.stringify(operation.tool.inputSchema).includes("local_worker"),
      );
      await assert.rejects(
        api(`/agents/${agent.id}/runs`, "POST", {}),
        /Hosted sandbox/,
      );
      assert.equal((await store.list("run")).length, 0);
      assert.equal(
        (await store.query("SELECT 1 FROM lux_reservations")).rowCount,
        0,
      );
      Object.assign(process.env, {
        LUX_RUNTIME: "local",
        LUX_LOCAL_INSTANCE: "lux-local-0123456789abcdef",
        LUX_WORKER_IMAGE: "b".repeat(64),
        LUX_WORKER_ORIGIN: "http://host.containers.internal:3100",
        LUX_WORKER_SECCOMP: "/tmp/chromium-seccomp.json",
      });
      assert.deepEqual((await api("/state")).availableExecutions, [
        "openai_hosted",
        "local_worker",
      ]);
      await api(`/agents/${agent.id}`, "PATCH", { execution: "local_worker" });
      const run = await api(`/agents/${agent.id}/runs`, "POST", {});
      assert.equal(run.execution, "local_worker");
      assert.equal(run.model, "gpt-6-luna");
      assert.equal(run.snapshot.agent.mode, agent.mode);
      assert.equal(run.snapshot.agent.maxFindings, agent.maxFindings);
      assert(run.prompts.explore);
      assert.equal(
        (
          await store.query(
            "SELECT worker_region,worker_nanos_per_second FROM lux_reservations",
          )
        ).rows[0].worker_region,
        "local",
      );
      await assert.rejects(
        api(`/agents/${agent.id}`, "PUT", {
          ...agent,
          execution: "openai_hosted",
        }),
        /Stop the current run/,
      );
      await dispatch(host);
      assert.equal(creates, 1);
      assert.equal(
        (await store.query("SELECT state FROM lux_jobs")).rows[0].state,
        "launching",
      );
      await dispatch(host);
      assert.equal(creates, 1);
      assert.equal(
        (await store.query("SELECT state FROM lux_jobs")).rows[0].state,
        "active",
      );
      assert.equal((await store.get("run", run.id)).state, "queued");
      await command(store, run.id, "stop");
      // The worker finishes target cleanup before the controller removes compute.
      await store.update("run", run.id, { state: "cleaning" });
      await store.update("run", run.id, {
        state: "stopped",
        completedAt: new Date().toISOString(),
      });
      await dispatch(host);
      assert.equal(destroys, 1);
      assert.equal(
        (await store.query("SELECT state FROM lux_jobs")).rows[0].state,
        "retired",
      );
      process.env.LUX_RUNTIME = "hosted";
      await api(`/agents/${agent.id}`, "PATCH", { execution: "openai_hosted" });
      assert.equal(
        (await store.get("agent", agent.id)).execution,
        "openai_hosted",
      );
      assert.equal((await store.get("run", run.id)).execution, "local_worker");
      process.env.LUX_RUNTIME = "local";
      const stopped = await store.get("run", run.id);
      assert.equal(stopped.state, "stopped");
      assert.equal((await runCost(store, stopped)).worker.estimatedMicros, 0);
      const continued = await continueRun(store, run.id, {
        requestId: randomUUID(),
        expectedContinuation: 0,
        additionalActions: 5,
        additionalMinutes: 1,
      });
      assert.equal(continued.execution, "local_worker");
      assert.equal(continued.model, "gpt-6-luna");
      await command(store, run.id, "stop");
      await dispatch(host);
      assert.equal(creates, 1);
      assert.equal(
        (
          await store.query(
            "SELECT 1 FROM lux_reservations WHERE settled_at IS NULL",
          )
        ).rowCount,
        0,
      );
      await mkdir("test-results/execution-parity", { recursive: true });
      await writeFile(
        "test-results/execution-parity/receipt.json",
        JSON.stringify(
          {
            passed: true,
            transport: "public API",
            database: "PostgreSQL",
            compute: "synthetic",
            execution: continued.execution,
            model: continued.model,
            creates,
            destroys,
            lostCreationReconciled: true,
            continuationRetainsSelection: true,
            hostedFallbacks: 0,
            unavailableSettingsRejected: [
              "create",
              "put",
              "patch",
              "copy",
              "setup",
              "launch defaults",
            ],
            hostedExecutions: ["openai_hosted"],
            localExecutions: ["openai_hosted", "local_worker"],
            legacyChoiceRequiresExplicitChange: true,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      process.env = previous;
    }
  },
);
