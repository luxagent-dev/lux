import { historicalWorker } from "./historical-worker.ts";
// Failure cases: missing usage hides a rejection, more paid input is sent,
// credentials escape, cleanup settles before absence, or a retry refunds twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { mkdir, writeFile } from "node:fs/promises";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema, MODEL } from "../src/domain.ts";
import { seal, unseal } from "../src/secrets.ts";
import { enqueue as nativeEnqueue, usageLedger } from "../src/hosted-runs.ts";
import { workerAPI } from "../src/worker-api.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { AgentsAPI } from "../src/provider.ts";
import { dispatch } from "../src/dispatch.ts";
import { settleReservation } from "../src/account-allowances.ts";
import { recordModelUsage, runCost } from "../src/costs.ts";
import { Runner } from "../src/runner.ts";
import { dispatchVanilla } from "../src/vanilla.ts";
import type { WorkerHost, WorkerMachine } from "../src/worker-host.ts";

test(
  "billing rejection crosses worker HTTP, API/MCP and safe settlement",
  {
    skip: !process.env.LUX_TEST_DATABASE_URL,
    timeout: 30000,
  },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `billing_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: isolated.toString(),
      LUX_RUNTIME: "hosted",
      LUX_TEST_TRANSPORT: "1",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_CSRF_SECRET: randomBytes(32).toString("hex"),
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "local-test",
      CLERK_SECRET_KEY: "local-test",
      CLERK_WEBHOOK_SIGNING_SECRET: "local-test",
      CRON_SECRET: "local-test",
      FLY_APP: "lux-test",
      FLY_API_TOKEN: "local-test",
      FLY_IMAGE: "registry.fly.io/lux-test@sha256:" + "a".repeat(64),
      S3_BUCKET: "lux-test",
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "test-only",
      AWS_SECRET_ACCESS_KEY: "test-only",
      LUX_BILLING_MODE: "",
    });
    const pool = database();
    await migrate(pool);
    const owner = `clerk:billing_${randomUUID()}`;
    const store = new PostgresStore(owner);
    const calls: string[] = [];
    const api = new AgentsAPI("sk-customer-model-private");
    const objects = new Map<string, Buffer>();
    const provider = createServer(async (req, res) => {
      if (req.url?.startsWith("/lux-test/")) {
        const key = req.url.split("?")[0]!;
        if (req.method === "PUT") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk);
          objects.set(key, Buffer.concat(chunks));
          res.writeHead(200, { ETag: '"test"' }).end();
        } else if (req.method === "GET") {
          const body = objects.get(key);
          res
            .writeHead(
              body ? 200 : 404,
              body
                ? {
                    "Content-Length": body.length,
                    "Content-Type": "application/json",
                  }
                : {},
            )
            .end(body);
        } else res.writeHead(204).end();
        return;
      }
      calls.push(`${req.method} ${req.url}`);
      const sessionId = req.url?.split("/")[3];
      let value: unknown;
      if (req.method === "POST" && req.url === "/agents/sessions") {
        let body = "";
        for await (const chunk of req) body += chunk;
        const input = JSON.parse(body);
        value = {
          id: `billing-${input.metadata.lux_run}`,
          agent: { model: MODEL },
          status: "running",
          required_actions: [],
          usage: null,
          metadata: input.metadata,
        };
      } else if (req.url?.includes("/turns?")) {
        value = {
          data: [
            {
              id: "rejected-turn",
              status: "failed",
              usage: null,
              created_at: Date.now() / 1000,
              error: {
                code: "usage_limit_exceeded",
                message:
                  "Provider billing limit reached. Bearer private-provider-value key sk-customer-model-private",
              },
            },
          ],
          has_more: false,
        };
      } else if (req.url?.includes("/items?")) {
        value = { data: [], has_more: false };
      } else if (req.url?.endsWith("/events")) {
        value = {};
      } else {
        value = {
          id: sessionId,
          agent: { model: MODEL },
          status: "failed",
          required_actions: [
            {
              type: "function_call",
              turn_id: "old-turn",
              call_id: "old-call",
              name: "inspect_run",
              arguments: {},
            },
          ],
          usage: null,
        };
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(value));
    });
    await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
    const providerAddress = provider.address();
    assert(providerAddress && typeof providerAddress === "object");
    process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${providerAddress.port}`;
    api.client = api.client.withOptions({
      baseURL: `http://127.0.0.1:${providerAddress.port}`,
    });
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      let response: Response;
      try {
        response = await workerAPI(
          new Request(`http://localhost${req.url}`, {
            method: req.method,
            headers: req.headers as Record<string, string>,
            body,
          }),
          req.url!.split("/").at(-1)!,
          api,
        );
      } catch (error) {
        response = failure(error);
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const address = server.address();
    assert(address && typeof address === "object");
    process.env.APP_ORIGIN = `http://127.0.0.1:${address.port}`;
    let child: ReturnType<typeof spawn> | undefined;
    let machine: WorkerMachine | null = null;
    try {
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner, seal("sk-customer-model-private", `${owner}:openai`)],
      );
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://billing.example.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          mode: "first",
          projectId: project.id,
          name: "Billing failure check",
          task: "Read one page",
          maxMinutes: 1,
          maxActions: 5,
          maxCostCents: 100,
        }),
      );
      const run = await enqueue(store, agent.id);
      const job = (
        await store.query("SELECT * FROM lux_jobs WHERE run_id=$1", [run.id])
      ).rows[0];
      const token = unseal(job.token_box, run.id);
      await store.query(
        "UPDATE lux_jobs SET state='active',machine_id='billing-process',started_at=now() WHERE run_id=$1",
        [run.id],
      );
      machine = {
        id: "billing-process",
        name: `lux-${run.id}`,
        state: "started",
        config: { metadata: { lux_run: run.id, lux_attempt: job.attempt_id } },
      };
      child = spawn(process.execPath, ["src/worker.ts"], {
        env: {
          NODE_ENV: "test",
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          LUX_TEST_TRANSPORT: "1",
          APP_ORIGIN: process.env.APP_ORIGIN,
          LUX_RUN_ID: run.id,
          LUX_RUN_TOKEN: token,
          LUX_EXPIRES_AT: String(Date.now() + 300000),
        },
        stdio: "pipe",
      });
      let output = "";
      child.stdout?.on("data", (data) => (output += data));
      child.stderr?.on("data", (data) => (output += data));
      const exit = await new Promise<number | null>((resolve, reject) => {
        child!.once("error", reject);
        child!.once("exit", resolve);
      });
      assert.equal(exit, 1, output);
      machine.state = "stopped";
      const failed = await store.get("run", run.id);
      assert.equal(failed.state, "blocked");
      assert.match(
        failed.error!,
        /usage_limit_exceeded: Provider billing limit reached/,
      );
      assert(!failed.error!.includes("private-provider-value"));
      assert(!failed.error!.includes("sk-customer-model-private"));
      assert.equal(failed.actions, 0);
      assert.equal(
        calls.filter((call) => call === "POST /agents/sessions").length,
        1,
      );
      assert(!calls.some((call) => call.endsWith("/events")));
      const before = await usageLedger(store);
      assert.equal(before.reservedMinutes, 11);
      await assert.rejects(
        settleReservation(store, run.id, job.attempt_id),
        /retirement must be confirmed/,
      );
      const host: WorkerHost = {
        list: async () => (machine ? [machine] : []),
        get: async () => machine,
        create: async () =>
          assert.fail("Cleanup must not create a replacement"),
        destroy: async () => {
          assert(child!.exitCode !== null);
          machine = null;
        },
      };
      await dispatch(host, api, false);
      assert.equal(machine, null);
      const after = await usageLedger(store);
      assert.equal(after.activeWorkers, 0);
      assert.equal(after.reservedMinutes, 0);
      assert.equal(after.usedMinutes, 1);
      await dispatch(host, api, false);
      await settleReservation(store, run.id, job.attempt_id);
      assert.deepEqual(await usageLedger(store), after);
      const sessions = (
        await store.query("SELECT closed FROM lux_sessions WHERE owner=$1", [
          owner,
        ])
      ).rows;
      assert(sessions.length === 1 && sessions.every((row) => row.closed));
      const detail = await (
        await hostedAPI(
          new Request(`${process.env.APP_ORIGIN}/api/runs/${run.id}`),
          owner,
        )
      ).json();
      assert.equal(detail.run.error, failed.error);
      assert(detail.cost.meteringUnknown);
      assert.equal(detail.cost.modelUsage[0].estimatedMicros, null);
      const mcp = await callCustomerTool(
        "lux_get_runs_by_id",
        { id: run.id },
        { id: "test", owner, scopes: ["read"] },
      );
      assert(!mcp.isError, JSON.stringify(mcp));
      assert(JSON.stringify(mcp).includes("usage_limit_exceeded"));
      assert(!JSON.stringify(mcp).includes("private-provider-value"));
      const unknown = await runCost(store, failed);
      const zero = {
        input_tokens: 0,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 0,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 0,
      };
      await recordModelUsage(
        store,
        failed,
        job.attempt_id,
        failed.sessionId!,
        "rejected-turn",
        "failed",
        zero,
      );
      await recordModelUsage(
        store,
        failed,
        job.attempt_id,
        failed.sessionId!,
        "__session__",
        "idle",
        zero,
      );
      const knownZero = await runCost(store, failed);
      assert.equal(knownZero.meteringUnknown, false);
      assert.equal(knownZero.model.estimatedMicros, 0);
      assert.equal((await store.get("run", run.id)).error, failed.error);
      const vanillaProject = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://hosted-billing.example.test" }),
      );
      const vanillaAgent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: vanillaProject.id,
          name: "Hosted billing check",
          task: "Read one page",
          mode: "vanilla",
        }),
      );
      const vanillaRun = await new Runner(store).startRun(vanillaAgent.id);
      const vanillaSession = `billing-${vanillaRun.id}`;
      await store.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase) VALUES($1,$2,$3,$4,'explore')",
        [vanillaSession, vanillaRun.id, owner, job.attempt_id],
      );
      await store.update("run", vanillaRun.id, {
        state: "running",
        sessionId: vanillaSession,
        sessionAttempt: job.attempt_id,
      });
      const fetchProvider = globalThis.fetch;
      t.mock.method(
        globalThis,
        "fetch",
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          const target = new URL(request.url);
          if (target.hostname !== "api.openai.com")
            return fetchProvider(request);
          return fetchProvider(
            new Request(
              `http://127.0.0.1:${providerAddress.port}${target.pathname.replace(/^\/v1/, "")}${target.search}`,
              request,
            ),
          );
        },
      );
      await dispatchVanilla(1);
      const vanillaFailure = await store.get("run", vanillaRun.id);
      assert.equal(vanillaFailure.state, "stopping");
      assert.match(
        vanillaFailure.error!,
        /usage_limit_exceeded: Provider billing limit reached/,
      );
      assert(!vanillaFailure.error!.includes("private-provider-value"));
      assert(!vanillaFailure.error!.includes("sk-customer-model-private"));
      const trace = await Promise.all(
        (await store.forRun("evidence", vanillaRun.id, false)).map((item) =>
          store.get("evidence", item.id),
        ),
      );
      assert(!JSON.stringify(trace).includes("sk-customer-model-private"));
      await dispatchVanilla(1);
      assert.equal((await store.get("run", vanillaRun.id)).state, "failed");
      assert.equal(
        (
          await store.query(
            "SELECT closed FROM lux_sessions WHERE session_id=$1",
            [vanillaSession],
          )
        ).rows[0].closed,
        true,
      );
      await mkdir("test-results/provider-billing", { recursive: true });
      await writeFile(
        "test-results/provider-billing/acceptance.json",
        JSON.stringify(
          {
            passed: true,
            provider: "Controlled HTTP rejection; no paid model request",
            worker: "Real Node worker process",
            detail,
            mcp,
            calls,
            exit,
            before,
            after,
            unknown,
            knownZero,
            vanillaFailure,
          },
          null,
          2,
        ),
      );
    } finally {
      if (child && child.exitCode === null) {
        child.kill("SIGKILL");
        await new Promise((r) => child!.once("exit", r));
      }
      server.closeAllConnections();
      provider.closeAllConnections();
      await Promise.all([
        new Promise<void>((r) => server.close(() => r())),
        new Promise<void>((r) => provider.close(() => r())),
      ]);
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);

async function enqueue(...args: Parameters<typeof nativeEnqueue>) {
  return historicalWorker(args[0], await nativeEnqueue(...args));
}
