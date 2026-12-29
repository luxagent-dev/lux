import { RUN_SCREENSHOT_BUDGET_BYTES } from "../src/screenshot-budget.ts";
import {
  enqueueHistorical,
  historicalWorker,
  withoutHostedLimits,
} from "./historical-worker.ts";
import { test } from "node:test";
import { APIConnectionTimeoutError } from "openai";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { gunzipSync, gzipSync } from "node:zlib";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore, database } from "../src/postgres.ts";
import { isDefaultScope } from "../src/scope.ts";
import { projectSchema, agentSchema, MODEL } from "../src/domain.ts";
import { digest, seal, unseal } from "../src/secrets.ts";
import {
  enqueue as nativeEnqueue,
  command,
  enqueueScheduled,
  continueRun,
  usageLedger,
} from "../src/hosted-runs.ts";
import { hostedAPI, csrf, failure } from "../src/hosted-api.ts";
import { customerRequest } from "../src/customer-requests.ts";
import { workerAPI, canSendRunInput } from "../src/worker-api.ts";
import { modelToolResult } from "../src/finding-report.ts";
import {
  remoteConnection,
  remoteStore,
  RemoteAgentsAPI,
} from "../src/remote.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import { workerHost } from "../src/worker-host.ts";
import type { WorkerHost, WorkerMachine } from "../src/worker-host.ts";
import { dispatch } from "../src/dispatch.ts";
import { deleteExpiredEvidence } from "../src/evidence-retention.ts";
import {
  deliverPendingWebhooks,
  queueCostAlert,
  queueReportedFinding,
  sendTestWebhook,
} from "../src/outgoing-webhook.ts";
import type { safeRequest } from "../src/network.ts";
import { createTarget } from "./target.ts";
import { WORKER_PROTOCOL } from "../src/worker-protocol.ts";
import { accountProvider } from "../src/account-openai.ts";
import { saveTrace, traceStep, spanId, evidenceTrace } from "../src/traces.ts";
import { saveLogin } from "../src/login-credentials.ts";
import { runCleanup } from "../src/customer-lifecycle.ts";

test("paused input uses saved time without extending active or exhausted runs", () => {
  const run = { state: "paused" as const, deadline: 50, remainingMs: 100 };
  assert(canSendRunInput(run, 100));
  assert(!canSendRunInput({ ...run, remainingMs: 0 }, 100));
  assert(!canSendRunInput({ ...run, remainingMs: undefined }, 100));
  assert(!canSendRunInput({ ...run, state: "running" }, 100));
  assert(!canSendRunInput({ ...run, state: "stopping" }, 100));
  assert(canSendRunInput({ ...run, state: "running", deadline: 200 }, 100));
});

test("credential encryption binds ciphertext to its owner and project", () => {
  process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  const encrypted = seal("private target value", "alice:project");
  assert.equal(unseal(encrypted, "alice:project"), "private target value");
  assert.throws(() => unseal(encrypted, "bob:project"));
  assert.throws(() => unseal(encrypted.slice(0, -4) + "AAAA", "alice:project"));
});

// Failure case: hosted Lux creates paid worker compute that nothing bills.
test("hosted Lux owns no worker compute", async (t) => {
  const previousRuntime = process.env.LUX_RUNTIME;
  delete process.env.LUX_RUNTIME;
  t.after(() => {
    if (previousRuntime === undefined) delete process.env.LUX_RUNTIME;
    else process.env.LUX_RUNTIME = previousRuntime;
  });
  const workers = await workerHost();
  await assert.rejects(
    workers.create(
      randomUUID(),
      randomUUID(),
      "test-token",
      Date.now() + 60000,
    ),
    /no worker compute/,
  );
  assert.deepEqual(await workers.list(), []);
  assert.equal(await workers.get("existing-machine"), null);
  await mkdir("test-results/billing-worker-guard", { recursive: true });
  await writeFile(
    "test-results/billing-worker-guard/receipt.json",
    JSON.stringify({ passed: true, hostedMachines: 0 }, null, 2),
  );
});

test(
  "hosted storage, admission, worker boundaries, evidence and lifecycle",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(
      new URL(url).pathname,
      /^\/lux_test_[a-z0-9_]+$/,
      "Use a disposable test database.",
    );
    const admin = new Pool({ connectionString: url });
    const schema = `hosted_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    process.env.LUX_TEST_TRANSPORT = "1";
    process.env.LUX_CSRF_SECRET = randomBytes(32).toString("hex");
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = "local-test";
    process.env.CLERK_SECRET_KEY = "local-test";
    process.env.CLERK_WEBHOOK_SIGNING_SECRET = "local-test";
    process.env.OPENAI_API_KEY = "local-test-not-real";
    process.env.CRON_SECRET = "local-test";
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    process.env.AWS_REGION = "us-east-1";
    process.env.AWS_ACCESS_KEY_ID = "local-test";
    process.env.AWS_SECRET_ACCESS_KEY = "local-test-only";
    process.env.S3_BUCKET = "lux-test";
    const pool = database();
    t.after(async () => {
      try {
        await pool.end();
      } finally {
        try {
          await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        } finally {
          await admin.end();
        }
      }
    });
    assert.equal(
      (await pool.query("SELECT current_schema() AS schema")).rows[0].schema,
      schema,
    );
    await migrate(pool);
    const objects = new Map<string, Buffer>();
    // S3 keeps each object's Content-Encoding and returns it on reads.
    const encodings = new Map<string, string>();
    let objectReads = 0;
    const s3 = createServer(async (req, res) => {
      assert.match(req.headers.authorization || "", /^AWS4-HMAC-SHA256 /);
      const key = req.url!.split("?")[0]!;
      if (req.method === "PUT") {
        assert.equal(req.headers["x-amz-server-side-encryption"], "AES256");
        // Like S3, refuse an overwrite only when the upload asks for that.
        if (req.headers["if-none-match"] === "*" && objects.has(key)) {
          res.writeHead(412).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        objects.set(key, Buffer.concat(chunks));
        const encoding = req.headers["content-encoding"];
        if (encoding) encodings.set(key, encoding);
        else encodings.delete(key);
        res.writeHead(200, { ETag: '"test"' }).end();
      } else if (req.method === "GET") {
        objectReads++;
        const body = objects.get(key);
        if (!body) {
          res.writeHead(404).end();
          return;
        }
        res
          .writeHead(200, {
            "Content-Length": body.length,
            "Content-Type": "application/json",
            ...(encodings.has(key)
              ? { "Content-Encoding": encodings.get(key) }
              : {}),
          })
          .end(body);
      } else if (req.method === "POST" && req.url!.includes("delete")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const keys = [
          ...Buffer.concat(chunks)
            .toString()
            .matchAll(/<Key>([^<]+)<\/Key>/g),
        ].map((match) => match[1]!);
        for (const object of keys) objects.delete(`/lux-test/${object}`);
        res
          .writeHead(200, { "Content-Type": "application/xml" })
          .end(
            `<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${keys.map((object) => `<Deleted><Key>${object}</Key></Deleted>`).join("")}</DeleteResult>`,
          );
      } else if (req.method === "DELETE") {
        objects.delete(key);
        res.writeHead(204).end();
      } else res.writeHead(405).end();
    });
    await new Promise<void>((r) => s3.listen(0, "127.0.0.1", r));
    const address = s3.address();
    assert(address && typeof address === "object");
    process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${address.port}`;
    const target = await createTarget();
    class FakeAPI extends AgentsAPI {
      override async retrieve(id: string) {
        return { id, status: "idle" } as Awaited<
          ReturnType<AgentsAPI["retrieve"]>
        >;
      }
      override async latestTurn(_id: string) {
        return null as Awaited<ReturnType<AgentsAPI["latestTurn"]>>;
      }
      override async create(
        instructions: string,
        _tools: Parameters<AgentsAPI["create"]>[1],
        _input: string,
        runId: string,
        attempt?: string,
      ) {
        assert(!instructions.includes("private-test-value"));
        return {
          id: `test-${runId}`,
          agent: { model: MODEL },
          status: "running",
          required_actions: [],
          metadata: { lux_run: runId, lux_attempt: attempt || "" },
        } as unknown as Awaited<ReturnType<AgentsAPI["create"]>>;
      }
      override async cancel(_id: string) {}
      override async message(_id: string, _message: string) {}
    }
    const fakeAPI = new FakeAPI("test");
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: Buffer.concat(chunks),
      });
      let response: Response;
      try {
        response = await workerAPI(
          request,
          req.url!.split("/").at(-1)!,
          fakeAPI,
        );
      } catch (error) {
        response = failure(error);
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const serverAddress = server.address();
    assert(serverAddress && typeof serverAddress === "object");
    const origin = `http://127.0.0.1:${serverAddress.port}`;
    process.env.APP_ORIGIN = origin;
    const webhookRequests: {
      body: string;
      headers: Record<string, string | string[] | undefined>;
    }[] = [];
    const webhookServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      webhookRequests.push({
        body: Buffer.concat(chunks).toString(),
        headers: req.headers,
      });
      res.writeHead(200).end("ignored response".repeat(1000));
    });
    await new Promise<void>((resolve) =>
      webhookServer.listen(0, "127.0.0.1", resolve),
    );
    const webhookAddress = webhookServer.address();
    assert(webhookAddress && typeof webhookAddress === "object");
    const webhookUrl = `http://127.0.0.1:${webhookAddress.port}/findings?private=value`;
    const owner = `test:${randomUUID()}`,
      alice = new PostgresStore(owner),
      bob = new PostgresStore(`test:${randomUUID()}`);
    await alice.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [owner, seal("sk-test-alice-openai", `${owner}:openai`)],
    );
    const project = await alice.insert(
      "project",
      projectSchema.parse({
        name: "Test",
        origin: target.origin,
        allowLocal: true,
        notes: "Invalid credentials must return HTTP 401.",
      }),
    );
    const agent = await alice.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Login",
        task: project.notes,
        maxMinutes: 5,
        rules: [
          { path: "/api/login", methods: ["POST"], effect: "session" },
          { path: "/api/correct/login", methods: ["POST"], effect: "session" },
        ],
      }),
    );
    let runner: Runner | undefined;
    try {
      for (const prefix of ["/api", "/api/v1"]) {
        const request = (path: string, method: string, body: unknown) =>
          hostedAPI(
            new Request(`${origin}${prefix}${path}`, {
              method,
              headers: {
                origin,
                "x-lux-csrf": csrf(owner),
                "content-type": "application/json",
              },
              body: JSON.stringify(body),
            }),
            owner,
            prefix === "/api/v1"
              ? { id: "scope-test", owner, scopes: ["write"] }
              : undefined,
          );
        const setupResponse = await request("/setup", "POST", {
          project: {
            origin,
          },
          agent: { name: "Default scope", task: "Check pages." },
        });
        assert.equal(setupResponse.status, 201);
        const setup = await setupResponse.json();
        assert.equal(setup.project.origin, process.env.APP_ORIGIN);
        assert(isDefaultScope(setup.agent.rules));
        const created = await request("/agents", "POST", {
          projectId: setup.project.id,
          name: "Empty scope",
          task: "Check pages.",
          rules: [],
        });
        assert.equal(created.status, 201);
        const saved = await created.json();
        assert(isDefaultScope(saved.rules));
        // The hosted sandbox cannot enforce custom rules, so they never save.
        await assert.rejects(
          request(`/agents/${saved.id}`, "PUT", {
            ...saved,
            rules: [{ path: "/login", methods: ["GET"] }],
          }),
          /can't enforce custom path rules/,
        );
        assert(isDefaultScope((await alice.get("agent", saved.id)).rules));
        const reset = await request(`/agents/${saved.id}`, "PUT", {
          ...saved,
          rules: [],
        });
        assert.equal(reset.status, 200);
        assert(isDefaultScope((await alice.get("agent", saved.id)).rules));
        await alice.query(
          "DELETE FROM lux_records WHERE owner=$1 AND id=ANY($2)",
          [owner, [saved.id, setup.agent.id, setup.project.id]],
        );
      }
      const quickstart = {
        project: {
          name: "Software target",
          origin: "https://quickstart.example.test",
        },
        agent: {
          name: "Software target",
          task: "Check the documented search command.",
          rules: [{ path: "/*", methods: ["GET"], purpose: "support" }],
          software: {
            packages: [{ name: "example-cli", version: "1.2.3" }],
            setup: [],
            commands: [
              {
                program: "example",
                prefix: ["search"],
                purpose: "Read-only search",
              },
            ],
            credentials: [{ label: "Test key", variable: "TEST_KEY" }],
          },
          mode: "first",
          maxFindings: 1,
          maxMinutes: 5,
          maxActions: 20,
          intervalMinutes: 0,
        },
        credentials: [
          {
            name: "LUX_TARGET_SOFTWARE_TEST_KEY",
            value: "private-quickstart-key",
          },
        ],
      };
      const approve = (body: unknown, token = false) =>
        hostedAPI(
          new Request(
            `${origin}${token ? "/api/v1" : "/api"}/quickstart/approve`,
            {
              method: "POST",
              headers: {
                origin,
                "x-lux-csrf": csrf(owner),
                "content-type": "application/json",
              },
              body: JSON.stringify(body),
            },
          ),
          owner,
          token ? { id: "scope-test", owner, scopes: ["write"] } : undefined,
        );
      await assert.rejects(
        () => approve(quickstart, true),
        /requires the credentials permission/,
      );
      await assert.rejects(
        () => approve({ ...quickstart, credentials: [] }),
        /exactly the credentials/,
      );
      // Hosted runs cannot enforce a custom software plan or its custom rules.
      await assert.rejects(
        () => approve(quickstart),
        /custom path rules or a custom software plan/,
      );
      assert.equal(
        (await alice.list("project")).some(
          (item) => item.origin === quickstart.project.origin,
        ),
        false,
      );
      const runCheck = () =>
        hostedAPI(
          new Request(`${origin}/api/agents/${agent.id}/preflight`, {
            method: "POST",
            headers: { origin, "x-lux-csrf": csrf(owner) },
          }),
          owner,
        );
      const webhookSecret = process.env.CLERK_WEBHOOK_SIGNING_SECRET;
      delete process.env.CLERK_WEBHOOK_SIGNING_SECRET;
      try {
        const response = await runCheck();
        assert.equal(response.status, 200);
        const check = await response.json();
        assert.equal(check.ready, false);
        assert.deepEqual(
          check.checks.find(
            (item: { label: string }) => item.label === "Agent availability",
          ),
          {
            label: "Agent availability",
            status: "fail",
            detail:
              "Lux cannot start agents right now. Please try again later.",
          },
        );
        assert(!JSON.stringify(check).includes("CLERK_WEBHOOK_SIGNING_SECRET"));
        for (const prefix of ["/api", "/api/v1"]) {
          const start = await hostedAPI(
            new Request(`${origin}${prefix}/agents/${agent.id}/runs`, {
              method: "POST",
              headers: {
                origin,
                "x-lux-csrf": csrf(owner),
                "content-type": "application/json",
              },
              body: "{}",
            }),
            owner,
          ).catch(failure);
          assert.equal(start.status, 503);
          assert.deepEqual(await start.json(), {
            error: "Lux is temporarily unavailable. Please try again later.",
          });
        }
        assert.equal((await alice.list("run")).length, 0);
      } finally {
        if (webhookSecret === undefined)
          delete process.env.CLERK_WEBHOOK_SIGNING_SECRET;
        else process.env.CLERK_WEBHOOK_SIGNING_SECRET = webhookSecret;
      }
      const available = await (await runCheck()).json();
      assert.equal(
        available.checks.find(
          (item: { label: string }) => item.label === "Agent availability",
        ).status,
        "pass",
      );
      await assert.rejects(() => bob.get("project", project.id), /not found/);
      await assert.rejects(
        () => bob.update("project", project.id, { name: "stolen" }),
        /not found/,
      );
      await assert.rejects(
        () => bob.insert("agent", { ...agent, projectId: project.id }),
        /not found/,
      );
      // Use a saved failing response to check the hosted replay boundary.
      {
        const sourceRunner = new Runner(alice, fakeAPI);
        const source = await sourceRunner.startRun(agent.id);
        const saved = await alice.insert("evidence", {
          runId: source.id,
          phase: "verify",
          kind: "http",
          contextId: randomUUID(),
          action: {
            identity: "original",
            method: "POST",
            url: target.origin + "/api/correct/login",
            body: "{}",
          },
          observation: {
            url: target.origin + "/api/correct/login",
            status: 200,
            body: "{}",
          },
        });
        const finding = await alice.insert("finding", {
          runId: source.id,
          projectId: project.id,
          title: "Saved rejection failure",
          surface: "/api/correct/login",
          method: "POST",
          severity: "medium",
          expected: "Invalid credentials in the response body",
          actual: "Empty response object",
          basis: project.notes,
          steps: "Submit an empty login request",
          evidenceIds: [saved.id],
          assertion: {
            field: "body",
            operator: "contains",
            value: "Invalid credentials",
          },
          status: "confirmed",
          fingerprint: "hosted-fix-fixture",
        });
        const listing = await (
          await hostedAPI(new Request(`${origin}/api/state`), owner)
        ).json();
        const listedFinding = listing.findings.find(
          (item: { id: string }) => item.id === finding.id,
        );
        assert.equal(listedFinding.title, finding.title);
        assert.equal(listedFinding.actual, undefined);
        assert.equal(listedFinding.steps, undefined);
        const listedRun = listing.runs.find(
          (item: { id: string }) => item.id === source.id,
        );
        assert.equal(listedRun.agentName, agent.name);
        assert.equal(listedRun.snapshot, undefined);
        assert.equal(listing.costs, undefined);
        await alice.update("run", source.id, { state: "stopped" });
        await alice.insert("evidence", { ...saved, contextId: randomUUID() });
        const fixRequest = (who: string) =>
          new Request(origin + `/api/findings/${finding.id}/verify-fix`, {
            method: "POST",
            headers: {
              origin,
              "x-lux-csrf": csrf(who),
              "content-type": "application/json",
            },
            body: "{}",
          });
        await assert.rejects(
          () => hostedAPI(fixRequest(bob.owner), bob.owner),
          /not found/,
        );
        const readsBeforeFix = objectReads;
        const fixResponse = await hostedAPI(fixRequest(owner), owner);
        assert.equal(fixResponse.status, 201);
        assert.equal(objectReads, readsBeforeFix + 1);
        const fix = await fixResponse.json();
        const access = { id: randomUUID(), owner, scopes: ["run"] };
        const requestKey = randomUUID();
        let executions = 0;
        const retry = () =>
          customerRequest(
            new Request(origin + `/api/v1/findings/${finding.id}/verify-fix`, {
              method: "POST",
              headers: {
                "idempotency-key": requestKey,
                "content-type": "application/json",
              },
              body: "{}",
            }),
            access,
            async () => {
              executions++;
              return Response.json(fix, { status: 201 });
            },
          );
        await retry();
        assert.equal(
          (await retry()).headers.get("Idempotency-Replayed"),
          "true",
        );
        assert.equal(executions, 1);
        await historicalWorker(alice, fix);
        const fixJob = (
          await pool.query("SELECT * FROM lux_jobs WHERE run_id=$1", [fix.id])
        ).rows[0]!;
        await pool.query("UPDATE lux_jobs SET state='active' WHERE run_id=$1", [
          fix.id,
        ]);
        const fixRpc = remoteConnection(
          origin,
          fix.id,
          unseal(fixJob.token_box, fix.id),
        );
        const fixStore = remoteStore(fixRpc);
        await assert.rejects(() => fixRpc("bootstrap", "get"), /out of date/);
        assert.equal((await alice.get("run", fix.id)).state, "blocked");
        assert.match((await alice.get("run", fix.id)).error!, /out of date/);
        await alice.update("run", fix.id, {
          state: "queued",
          error: undefined,
        });
        await assert.rejects(
          () => fixRpc("bootstrap", "get", [WORKER_PROTOCOL]),
          /does not support/,
        );
        await fixRpc("bootstrap", "get", [WORKER_PROTOCOL, "verify-fix-v1"]);
        await assert.rejects(
          () => fixRpc("provider", "create", []),
          /model|exploration/i,
        );
        await assert.rejects(
          async () =>
            fixStore.update("run", fix.id, {
              fixResult: { status: "fixed", evidenceId: saved.id },
            }),
          /incomplete/,
        );
        await assert.rejects(
          () => command(alice, fix.id, "message", "Change the assertion"),
          /saved|instructions/i,
        );
        const replay = new Runner(fixStore, new RemoteAgentsAPI(fixRpc));
        await replay.step(fix.id);
        const currentFix = await alice.get("run", fix.id);
        assert(currentFix.fixEvidenceId);
        for (const result of [
          {
            status: "still_failing" as const,
            evidenceId: currentFix.fixEvidenceId,
          },
          { status: "fixed" as const, evidenceId: saved.id },
        ])
          await assert.rejects(
            async () => fixStore.update("run", fix.id, { fixResult: result }),
            /does not match/,
          );
        for (
          let i = 0;
          i < 6 && (await alice.get("run", fix.id)).state !== "completed";
          i++
        )
          await replay.step(fix.id);
        assert.equal(
          (await alice.get("run", fix.id)).fixResult?.status,
          "fixed",
        );
        assert.equal((await alice.get("run", fix.id)).state, "completed");
        class ScopedStore extends PostgresStore {
          override async list<
            K extends keyof import("../src/domain.ts").Records,
          >(kind: K): Promise<import("../src/domain.ts").Records[K][]> {
            assert(!["finding", "run"].includes(kind));
            return super.list(kind);
          }
        }
        const scoped = new ScopedStore(owner);
        for (const suffix of ["", "/export"]) {
          const detail = await (
            await hostedAPI(
              new Request(`${origin}/api/runs/${source.id}${suffix}`),
              owner,
              undefined,
              scoped,
            )
          ).json();
          assert.equal(detail.findings.length, 1);
          assert.equal(detail.findings[0].id, finding.id);
          assert.equal(detail.findings[0].resolution, "fixed");
          assert.equal(detail.findings[0].fixRunId, fix.id);
        }
        await replay.executor.closeRun(fix.id);
        await pool.query(
          "UPDATE lux_jobs SET state='retired' WHERE run_id=$1",
          [fix.id],
        );
        const retentionRequest = (days: number) =>
          hostedAPI(
            new Request(`${origin}/api/account/evidence-retention`, {
              method: "PUT",
              headers: {
                origin,
                "x-lux-csrf": csrf(owner),
                "content-type": "application/json",
              },
              body: JSON.stringify({ days }),
            }),
            owner,
          );
        assert.equal((await retentionRequest(0).catch(failure)).status, 400);
        assert.equal((await retentionRequest(1)).status, 200);
        assert.equal(
          (
            await (
              await hostedAPI(new Request(`${origin}/api/account`), owner)
            ).json()
          ).evidenceRetention.days,
          1,
        );
        await alice.update("finding", finding.id, {
          reportAttachments: [{ evidenceId: saved.id, kind: "network" }],
        });
        await alice.query(
          "UPDATE lux_records SET data=data || jsonb_build_object('state','blocked','completedAt',(now()-interval '2 days')::text) WHERE owner=$1 AND kind='run' AND id=$2",
          [owner, source.id],
        );
        assert.equal((await retentionRequest(365)).status, 200);
        assert.equal((await alice.get("evidence", saved.id)).id, saved.id);
        const runRevision = async () =>
          (
            await (
              await hostedAPI(
                new Request(`${origin}/api/runs/${source.id}/revision`),
                owner,
              )
            ).json()
          ).revision as string;
        const beforeExpiry = await runRevision();
        assert.equal((await retentionRequest(1)).status, 200);
        await alice.query(
          "UPDATE lux_records SET data=data-'completedAt' WHERE owner=$1 AND kind='run' AND id=$2",
          [owner, source.id],
        );
        assert.equal((await alice.get("evidence", saved.id)).id, saved.id);
        await alice.query(
          "UPDATE lux_records SET data=data || jsonb_build_object('completedAt',(now()-interval '2 days')::text) WHERE owner=$1 AND kind='run' AND id=$2",
          [owner, source.id],
        );
        assert.notEqual(await runRevision(), beforeExpiry);
        await alice.query(
          "INSERT INTO lux_calls(owner,run_id,phase,call_id,state,result) VALUES($1,$2,'verify','retained','done','private result')",
          [owner, source.id],
        );
        await alice.query(
          "INSERT INTO lux_rpc(run_id,request_id,state,response) VALUES($1,$2,'done','private response')",
          [source.id, randomUUID()],
        );
        // A delivered message and one the finished run never read.
        await alice.query(
          "INSERT INTO lux_commands(id,owner,run_id,command,message,state) VALUES($1,$3,$4,'message','private message','done'),($2,$3,$4,'message','unread message','pending')",
          [randomUUID(), randomUUID(), owner, source.id],
        );
        const commands = async () =>
          (
            await alice.query(
              "SELECT count(*)::int AS n FROM lux_commands WHERE run_id=$1",
              [source.id],
            )
          ).rows[0].n;
        assert.deepEqual(await alice.forRun("evidence", source.id, false), []);
        await assert.rejects(() => alice.get("evidence", saved.id), /expired/);
        const readsBeforeExpiry = objectReads;
        assert.equal(
          (
            await hostedAPI(
              new Request(`${origin}/api/evidence/${saved.id}`),
              owner,
            ).catch(failure)
          ).status,
          410,
        );
        assert.equal(objectReads, readsBeforeExpiry);
        const expiredDetail = await (
          await hostedAPI(new Request(`${origin}/api/runs/${source.id}`), owner)
        ).json();
        assert.equal(expiredDetail.evidenceExpired, true);
        assert.equal(expiredDetail.evidence.length, 0);
        assert.equal(expiredDetail.findings[0].id, finding.id);
        await assert.rejects(
          () =>
            continueRun(alice, source.id, {
              requestId: randomUUID(),
              expectedContinuation: 0,
              additionalActions: 1,
              additionalMinutes: 1,
            }),
          /Evidence has expired/,
        );
        const report = await (
          await hostedAPI(
            new Request(`${origin}/api/findings/${finding.id}/report`),
            owner,
          )
        ).json();
        assert.deepEqual(report.attachments, []);
        assert.equal(report.finding.id, finding.id);
        assert.equal(await deleteExpiredEvidence(5), 2);
        assert.equal(
          [...objects.keys()].filter((key) => key.includes(`/${source.id}/`))
            .length,
          0,
        );
        assert.equal(
          (
            await alice.query(
              "SELECT count(*)::int AS n FROM lux_calls WHERE run_id=$1",
              [source.id],
            )
          ).rows[0].n,
          0,
        );
        assert.equal(
          (
            await alice.query(
              "SELECT count(*)::int AS n FROM lux_rpc WHERE run_id=$1",
              [source.id],
            )
          ).rows[0].n,
          0,
        );
        assert.equal(await commands(), 0, "Expired runs keep no messages");
        await alice.query(
          "INSERT INTO lux_calls(owner,run_id,phase,call_id,state,result) VALUES($1,$2,'verify','late-copy','done','private result')",
          [owner, source.id],
        );
        await alice.query(
          "INSERT INTO lux_commands(id,owner,run_id,command,message,state) VALUES($1,$2,$3,'message','late message','done')",
          [randomUUID(), owner, source.id],
        );
        assert.equal(await deleteExpiredEvidence(5), 0);
        assert.equal(await commands(), 0, "A late message is purged too");
        assert.equal(
          (
            await alice.query(
              "SELECT count(*)::int AS n FROM lux_calls WHERE run_id=$1",
              [source.id],
            )
          ).rows[0].n,
          0,
        );
        assert.equal(
          (await alice.get("finding", finding.id)).title,
          finding.title,
        );
        await mkdir("test-results/readiness-f01", { recursive: true });
        await writeFile(
          "test-results/readiness-f01/receipt.json",
          JSON.stringify(
            {
              passed: true,
              unfinishedBlockedEvidenceReadable: true,
              finishedBlockedEvidenceDenied: true,
              expiredEvidenceStatus: 410,
              evidenceObjectsRemoved: true,
              replayDataRemoved: true,
              messagesRemoved: true,
              findingSummaryRetained: true,
            },
            null,
            2,
          ),
        );
        await retentionRequest(30);
      }
      const usageBefore = (
        await pool.query("SELECT * FROM lux_usage ORDER BY owner,month")
      ).rows;
      await assert.rejects(enqueue(alice, agent.id, true), /schedule/);
      assert.deepEqual(
        (await pool.query("SELECT * FROM lux_usage ORDER BY owner,month")).rows,
        usageBefore,
      );
      await alice.update("agent", agent.id, {
        intervalMinutes: 60,
        nextRunAt: 1,
        lastScheduledRunAt: 0,
        scheduleWindow: {
          days: [0, 1, 2, 3, 4, 5, 6],
          start: "00:00",
          end: "24:00",
          maxRunsPerMonth: 1,
        },
      });
      const starts = await Promise.allSettled([
        enqueue(alice, agent.id, true),
        enqueue(new PostgresStore(owner), agent.id, true),
      ]);
      assert.equal((await alice.get("agent", agent.id)).scheduledRuns, 1);
      await alice.update("agent", agent.id, { intervalMinutes: 0 });
      assert.equal(starts.filter((s) => s.status === "fulfilled").length, 1);
      const run = (await alice.list("run"))[0]!;
      // Trace payloads use the real private object store and owner-scoped API.
      const trace = await saveTrace(
        alice,
        run,
        traceStep(run, "test:private-trace", {
          type: "message",
          name: "Agent message",
          status: "completed",
          timing: "observed",
          parentId: spanId(`run:${run.id}`),
        }),
        { content: "Trace proof private-trace-secret" },
        ["private-trace-secret"],
      );
      const savedTrace = await alice.get("evidence", trace.id);
      assert(savedTrace.observation.body?.includes("Trace proof [redacted]"));
      assert(
        !JSON.stringify(
          (await alice.forRun("evidence", run.id, false)).find(
            (item) => item.id === trace.id,
          ),
        ).includes("Trace proof"),
      );
      await assert.rejects(() => bob.get("evidence", trace.id), /not found/);
      assert.equal(
        (
          await saveTrace(alice, run, savedTrace.trace!, {
            content: "duplicate",
          })
        ).id,
        trace.id,
      );
      const traceResponse = await hostedAPI(
        new Request(`${origin}/api/v1/runs/${run.id}/trace`),
        owner,
        { id: "trace-proof", owner, scopes: ["read"] },
      );
      assert.equal(traceResponse.status, 200);
      const traceDocument = await traceResponse.json();
      assert(
        traceDocument.resourceSpans[0].scopeSpans[0].spans.some(
          (span: { spanId: string }) =>
            span.spanId === savedTrace.trace?.spanId,
        ),
      );
      assert(!JSON.stringify(traceDocument).includes("private-trace-secret"));
      await assert.rejects(
        () =>
          hostedAPI(
            new Request(`${origin}/api/runs/${run.id}/trace`),
            bob.owner,
          ),
        /not found/,
      );
      const counted = new PostgresStore(owner, pool);
      const query = counted.query.bind(counted);
      let queries = 0;
      counted.query = (...args) => {
        queries++;
        return query(...args);
      };
      assert((await counted.forRun("event", run.id)).length > 0);
      assert.equal(queries, 1);
      queries = 0;
      assert.deepEqual(await counted.forRun("resource", run.id), []);
      assert.equal(queries, 1);
      await assert.rejects(
        () => counted.forRun("event", randomUUID()),
        /not found/,
      );
      await assert.rejects(
        () => counted.forRun("event", "invalid"),
        /not found/,
      );
      await assert.rejects(() => bob.forRun("event", run.id), /not found/);
      const job = (
        await pool.query("SELECT * FROM lux_jobs WHERE run_id=$1", [run.id])
      ).rows[0]!;
      const token = unseal(job.token_box, run.id),
        rpc = remoteConnection(origin, run.id, token),
        remote = remoteStore(rpc);
      await pool.query(
        "UPDATE lux_jobs SET state='active',machine_id='test-machine',started_at=now() WHERE run_id=$1",
        [run.id],
      );
      await assert.rejects(async () => remote.get("project", project.id));
      const foreignCandidate = (await alice.list("finding")).find(
        (f) => f.runId !== run.id,
      );
      assert(foreignCandidate);
      await assert.rejects(
        async () =>
          remote.update("run", run.id, { candidateId: foreignCandidate.id }),
        /outside this run/,
      );
      assert.equal((await alice.get("run", run.id)).candidateId, undefined);

      // A valid split item goes through staging and the locked insert. Both
      // checks see the same immutable part, even when an ID changes case.
      const beforeTrace = objectReads;
      const payload = { text: "x".repeat(30001) };
      const split = await saveTrace(
        remote,
        run,
        traceStep(run, "split", {
          type: "message",
          name: "Message",
          status: "completed",
          timing: "observed",
        }),
        payload,
      );
      const saveReads = objectReads - beforeTrace;
      const [partId] = split.trace!.parts!;
      assert(partId);
      const first = JSON.stringify(payload).slice(0, 30000);
      const tail = JSON.stringify(payload).slice(30000);
      const beforeRepeat = objectReads;
      const repeated = await Promise.allSettled([
        remote.insert("evidence", {
          runId: run.id,
          phase: "explore",
          contextId: run.id,
          kind: "trace",
          action: split.action,
          observation: { body: first },
          trace: {
            ...split.trace!,
            source: "repeated",
            parts: [partId, partId.toUpperCase(), partId],
            payloadHash: createHash("sha256")
              .update(first + tail + tail + tail)
              .digest("hex"),
          },
        }),
      ]);
      t.diagnostic(
        JSON.stringify({
          saveReads,
          repeatReads: objectReads - beforeRepeat,
          repeated: repeated[0].status,
        }),
      );
      assert.equal(repeated[0].status, "rejected");
      assert.match(
        String(repeated[0].reason),
        /Invalid trace content reference/,
      );
      const leaf = {
        runId: run.id,
        phase: "explore" as const,
        kind: "trace",
        contextId: run.id,
        action: { action: "Saved content part" },
        observation: { body: tail },
        trace: traceStep(run, "leaf", {
          type: "evidence",
          name: "Saved content part",
          status: "completed",
          timing: "observed",
          fragmentOf: split.trace!.spanId,
        }),
      };
      for (const changes of [
        { kind: "http" },
        {
          observation: {
            body: tail,
            file: {
              name: "file",
              size: 3,
              sha256: "a".repeat(64),
              data: "YWJj",
            },
          },
        },
        { action: { action: "Saved content part", extra: [tail] } },
        { trace: { ...leaf.trace, preview: tail } },
        { trace: { ...split.trace!, fragmentOf: split.trace!.spanId } },
      ]) {
        await assert.rejects(
          async () => remote.insert("evidence", { ...leaf, ...changes }),
          /Invalid trace content reference/,
        );
      }
      assert.equal(objectReads, beforeRepeat);
      assert.equal(saveReads, 1);
      await assert.rejects(
        async () =>
          remote.insert("evidence", {
            ...leaf,
            observation: { body: first },
            trace: {
              ...split.trace!,
              source: "bad-hash",
              payloadHash: "0".repeat(64),
            },
          }),
        /Trace content integrity check failed/,
      );
      assert.equal(objectReads, beforeRepeat + 1);
      assert.equal(
        (await remote.get("evidence", split.id)).observation.body,
        JSON.stringify(payload),
      );

      // A worker checks its run about once a second. Reads have no effect to
      // replay, so they keep no receipt and do not wait for the account lock
      // that the account's own changes hold.
      const receipts = async () =>
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM lux_rpc WHERE run_id=$1",
            [run.id],
          )
        ).rows[0].n;
      const receiptsBeforeRead = await receipts();
      const accountLock = await pool.connect();
      try {
        await accountLock.query("BEGIN");
        await accountLock.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
          [owner],
        );
        const read = await Promise.race([
          remote.get("run", run.id),
          new Promise((resolve) => setTimeout(resolve, 3000, "blocked")),
        ]);
        assert.notEqual(read, "blocked", "A worker read waited for the lock.");
        assert.equal((read as { id: string }).id, run.id);
        assert.equal((await remote.forRun("event", run.id)).length > 0, true);
        assert.equal(typeof (await remote.screenshotBytes(run.id)), "number");
      } finally {
        await accountLock.query("ROLLBACK");
        accountLock.release();
      }
      assert.equal(await receipts(), receiptsBeforeRead);

      await assert.rejects(
        async () => remote.get("run", randomUUID()),
        /not found|outside/,
      );
      await assert.rejects(
        async () => remote.update("run", run.id, { snapshot: run.snapshot }),
        /Immutable/,
      );
      await assert.rejects(
        () =>
          remoteConnection(origin, run.id, "wrong")("store", "get", [
            "run",
            run.id,
          ]),
        /authorization/,
      );
      const unauth = new Request(`${origin}/api/projects`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://attacker.test",
        },
        body: "{}",
      });
      await assert.rejects(() => hostedAPI(unauth, owner), /Cross-origin/);
      const save = new Request(
        `${origin}/api/projects/${project.id}/credentials`,
        {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            origin,
            "x-lux-csrf": csrf(owner),
          },
          body: JSON.stringify({
            name: "LUX_TARGET_TEST",
            value: "private-test-value",
          }),
        },
      );
      // Target tokens are saved API tokens. Only software credentials use
      // this endpoint.
      await assert.rejects(() => hostedAPI(save, owner), /not configured/);
      const boot = await rpc<{ credentials: Record<string, string> }>(
        "bootstrap",
        "get",
        [WORKER_PROTOCOL],
      );
      assert.deepEqual(boot.credentials, {});
      // The worker must use the same time limit as the agent configuration.
      await remote.update("run", run.id, { remainingMs: 1440 * 60000 });
      assert.equal((await alice.get("run", run.id)).remainingMs, 1440 * 60000);
      await assert.rejects(
        async () =>
          remote.update("run", run.id, { remainingMs: 1440 * 60000 + 1 }),
        /remainingMs/,
      );
      assert(
        (
          await pool.query(
            "SELECT machine_started_at FROM lux_reservations WHERE owner=$1 AND run_id=$2",
            [owner, run.id],
          )
        ).rows[0]!.machine_started_at,
      );
      // Use the same execution and verification code over the real HTTP broker.
      await alice.update("run", run.id, {
        snapshot: {
          ...run.snapshot,
          project,
        },
      });
      runner = new Runner(remote, new RemoteAgentsAPI(rpc));
      await runner.step(run.id);
      // A password typed during a real worker call must also be removed from
      // later provider messages. The broker saves it encrypted until retention.
      const traceSecret = "typed-trace-private";
      const traceSession = `test-${run.id}`;
      await remote.beginCall(
        run.id,
        `explore:${traceSession}`,
        "trace-private-call",
      );
      await remote.finishCall(
        run.id,
        `explore:${traceSession}`,
        "trace-private-call",
        { success: true, output: "{}" },
        [traceSecret],
      );
      const encryptedTraceSecrets = await alice.query(
        "SELECT value FROM lux_trace_secrets WHERE owner=$1 AND run_id=$2",
        [owner, run.id],
      );
      assert.equal(encryptedTraceSecrets.rowCount, 1);
      assert(!encryptedTraceSecrets.rows[0].value.includes(traceSecret));
      const tracingAPI = await accountProvider(
        alice,
        true,
        await alice.get("run", run.id),
      );
      tracingAPI.client = tracingAPI.client.withOptions({
        fetch: async (input, init) => {
          const request = new Request(input, init);
          assert.equal(
            request.headers.get("authorization"),
            "Bearer sk-test-alice-openai",
          );
          if (request.url.includes("/items"))
            return Response.json({
              data: [
                {
                  id: "typed-message",
                  turn_id: "typed-turn",
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [
                    { type: "output_text", text: `I entered ${traceSecret}.` },
                  ],
                },
              ],
              has_more: false,
            });
          if (request.url.includes("/turns"))
            return Response.json({
              data: [
                {
                  id: "typed-turn",
                  status: "completed",
                  created_at: Date.now() / 1000,
                  completed_at: Date.now() / 1000,
                },
              ],
              has_more: false,
            });
          return Response.json({
            id: traceSession,
            status: "idle",
            created_at: Date.now() / 1000,
          });
        },
      });
      await tracingAPI.retrieve(traceSession);
      const typedMessage = (await alice.forRun("evidence", run.id, false)).find(
        (item) => item.trace?.itemId === "typed-message",
      )!;
      assert(
        (
          await alice.get("evidence", typedMessage.id)
        ).observation.body?.includes("I entered [redacted]."),
      );
      assert.equal(await runner.api.latestTurn(`test-${run.id}`), null);
      await assert.rejects(
        () => runner!.api.latestTurn("another-session"),
        /outside/,
      );
      const retrieve = fakeAPI.retrieve;
      const latestTurn = fakeAPI.latestTurn;
      fakeAPI.retrieve = async (id: string) =>
        ({
          id,
          status: "idle",
          agent: { model: MODEL },
          required_actions: [],
          usage: {
            input_tokens: 100,
            input_tokens_details: { cached_tokens: 20 },
            output_tokens: 50,
            output_tokens_details: { reasoning_tokens: 10 },
            total_tokens: 150,
          },
        }) as unknown as Awaited<ReturnType<AgentsAPI["retrieve"]>>;
      fakeAPI.latestTurn = async () =>
        ({
          id: "rejected-turn",
          status: "completed",
          inactiveToolTurn: true,
        }) as NonNullable<Awaited<ReturnType<AgentsAPI["latestTurn"]>>>;
      await runner.step(run.id);
      assert.equal(
        (await alice.get("run", run.id)).sessionRecoveryAttempted,
        true,
      );
      assert.equal(
        (await alice.get("run", run.id)).ignoredTurnId,
        "rejected-turn",
      );
      fakeAPI.retrieve = retrieve;
      fakeAPI.latestTurn = latestTurn;
      fakeAPI.latestTurn = async () =>
        ({
          id: "metered-turn",
          status: "completed",
          usage: {
            input_tokens: 100,
            input_tokens_details: { cached_tokens: 20 },
            output_tokens: 50,
            output_tokens_details: { reasoning_tokens: 10 },
            total_tokens: 150,
          },
        }) as NonNullable<Awaited<ReturnType<AgentsAPI["latestTurn"]>>>;
      await runner.api.latestTurn(`test-${run.id}`);
      await runner.api.latestTurn(`test-${run.id}`);
      assert.equal(
        (
          await alice.query(
            "SELECT count(*)::int AS count FROM lux_model_usage WHERE owner=$1 AND run_id=$2 AND turn_id='metered-turn'",
            [owner, run.id],
          )
        ).rows[0]!.count,
        1,
      );
      fakeAPI.latestTurn = async () =>
        ({
          id: "unmetered-turn",
          status: "completed",
          usage: null,
        }) as NonNullable<Awaited<ReturnType<AgentsAPI["latestTurn"]>>>;
      fakeAPI.retrieve = async (id: string) =>
        ({
          id,
          status: "idle",
          usage: {
            input_tokens: 200,
            input_tokens_details: { cached_tokens: 40 },
            output_tokens: 100,
            output_tokens_details: { reasoning_tokens: 20 },
            total_tokens: 300,
          },
        }) as Awaited<ReturnType<AgentsAPI["retrieve"]>>;
      await runner.api.latestTurn(`test-${run.id}`);
      assert.equal((await alice.get("run", run.id)).state, "running");
      assert.equal(
        (
          await alice.query(
            "SELECT state FROM lux_model_usage WHERE owner=$1 AND run_id=$2 AND turn_id='__session__'",
            [owner, run.id],
          )
        ).rows[0]!.state,
        "estimated",
      );
      await alice.query(
        "UPDATE lux_model_usage SET state='unknown',estimated_usd_micros=NULL WHERE owner=$1 AND run_id=$2 AND turn_id='__session__'",
        [owner, run.id],
      );
      fakeAPI.retrieve = async (id: string) =>
        ({ id, status: "idle", usage: null }) as Awaited<
          ReturnType<AgentsAPI["retrieve"]>
        >;
      assert.equal(await runner.api.latestTurn(`test-${run.id}`), null);
      assert.equal((await alice.get("run", run.id)).state, "running");
      // A known failure must not wait for a usage fallback or become zero cost.
      fakeAPI.latestTurn = async () =>
        ({
          id: "billing-rejected-turn",
          status: "failed",
          usage: null,
          error: {
            code: "usage_limit_exceeded",
            message: "Provider billing limit reached.",
          },
        }) as NonNullable<Awaited<ReturnType<AgentsAPI["latestTurn"]>>>;
      fakeAPI.retrieve = async () =>
        assert.fail("Failed turns must return before usage fallback");
      const rejected = await runner.api.latestTurn(`test-${run.id}`);
      assert.equal(rejected?.error?.code, "usage_limit_exceeded");
      assert.equal(
        (
          await alice.query(
            "SELECT state,estimated_usd_micros FROM lux_model_usage WHERE owner=$1 AND run_id=$2 AND turn_id='billing-rejected-turn'",
            [owner, run.id],
          )
        ).rows[0]!.state,
        "unknown",
      );
      fakeAPI.latestTurn = async () =>
        ({
          id: "unmetered-turn",
          status: "completed",
          usage: null,
        }) as NonNullable<Awaited<ReturnType<AgentsAPI["latestTurn"]>>>;
      fakeAPI.retrieve = async (id: string) =>
        ({
          id,
          status: "idle",
          usage: {
            input_tokens: 200,
            input_tokens_details: { cached_tokens: 40 },
            output_tokens: 100,
            output_tokens_details: { reasoning_tokens: 20 },
            total_tokens: 300,
          },
        }) as Awaited<ReturnType<AgentsAPI["retrieve"]>>;
      assert.equal(
        (await runner.api.latestTurn(`test-${run.id}`))?.id,
        "unmetered-turn",
      );
      assert.equal((await alice.get("run", run.id)).state, "running");
      const sessionCost = (
        await alice.query(
          "SELECT estimated_usd_micros FROM lux_model_usage WHERE owner=$1 AND run_id=$2 AND turn_id='__session__'",
          [owner, run.id],
        )
      ).rows[0]!.estimated_usd_micros;
      fakeAPI.retrieve = retrieve;
      fakeAPI.latestTurn = latestTurn;
      const providerResult = fakeAPI.result;
      const imageEvidence = await remote.insert("evidence", {
        runId: run.id,
        phase: "explore",
        kind: "browser",
        contextId: randomUUID(),
        action: { action: "screenshot" },
        observation: {
          url: target.origin + "/login",
          screenshot: { mediaType: "image/jpeg", data: "/9j/2Q==" },
        },
      });
      const imageResult = modelToolResult(imageEvidence);
      let imageDelivered = false;
      fakeAPI.result = async (_id, _action, result) => {
        assert(result.success);
        assert.deepEqual(result.imageEvidenceIds, [imageEvidence.id]);
        assert.deepEqual(await fakeAPI.readImage!(imageEvidence.id), {
          mediaType: "image/jpeg",
          data: "/9j/2Q==",
        });
        await assert.rejects(() => fakeAPI.readImage!(randomUUID()));
        imageDelivered = true;
        return undefined;
      };
      const pendingCall = {
        type: "function_call",
        turn_id: "pending-turn",
        call_id: "pending-call",
        name: "inspect_run",
        arguments: {},
      } as Parameters<AgentsAPI["result"]>[1];
      await alice.beginCall(run.id, `explore:test-${run.id}`, "pending-call");
      await remote.finishCall(
        run.id,
        `explore:test-${run.id}`,
        "pending-call",
        imageResult,
      );
      await alice.query(
        "UPDATE lux_model_usage SET state='unknown',estimated_usd_micros=NULL WHERE owner=$1 AND run_id=$2 AND turn_id='__session__'",
        [owner, run.id],
      );
      await runner.api.result(`test-${run.id}`, pendingCall, {
        success: true,
        output: "{}",
      });
      assert(
        imageDelivered,
        "The hosted broker must resolve durable image references within the run",
      );
      assert(
        !String(
          (await alice.call(run.id, `explore:test-${run.id}`, "pending-call"))
            ?.result,
        ).includes("/9j/"),
      );
      await alice.query("DELETE FROM lux_records WHERE owner=$1 AND id=$2", [
        owner,
        imageEvidence.id,
      ]);
      assert.equal((await alice.get("run", run.id)).state, "running");
      await alice.query(
        "UPDATE lux_model_usage SET state='estimated',estimated_usd_micros=$3 WHERE owner=$1 AND run_id=$2 AND turn_id='__session__'",
        [owner, run.id, sessionCost],
      );
      fakeAPI.result = providerResult;
      let blockedModelResults = 0;
      fakeAPI.result = async () => {
        blockedModelResults++;
        throw new Error("Paused tools must not start another model turn.");
      };
      const blockerAction = {
        type: "function_call",
        turn_id: "blocker-turn",
        call_id: randomUUID(),
        name: "report_blocker",
        arguments: {
          reason: "Controlled setup blocker; no useful test remains.",
        },
      } as Parameters<AgentsAPI["result"]>[1];
      await runner.execute(await remote.get("run", run.id), blockerAction);
      assert.equal((await remote.get("run", run.id)).state, "pausing");
      await runner.api.result(`test-${run.id}`, blockerAction, {
        success: true,
        output: "Only the durable result may be acknowledged.",
      });
      await assert.rejects(
        () =>
          runner!.api.result(
            `test-${run.id}`,
            { ...blockerAction, call_id: randomUUID() },
            { success: true, output: "{}" },
          ),
        /Tool result is not durable/,
      );
      await runner.step(run.id);
      assert.equal((await remote.get("run", run.id)).state, "paused");
      assert.equal(blockedModelResults, 0);
      await runner.control(run.id, "resume");
      assert.equal((await remote.get("run", run.id)).state, "running");
      fakeAPI.result = providerResult;
      // Restore the synthetic usage record after the pause read.
      await alice.query(
        "UPDATE lux_model_usage SET state='estimated',estimated_usd_micros=$3 WHERE owner=$1 AND run_id=$2 AND turn_id='__session__'",
        [owner, run.id, sessionCost],
      );
      await mkdir("test-results/browser-verification", { recursive: true });
      await writeFile(
        "test-results/browser-verification/blocker-handoff.json",
        JSON.stringify(
          {
            passed: true,
            paused: true,
            resumed: true,
            durableResultRequired: true,
            extraModelTurns: blockedModelResults,
          },
          null,
          2,
        ),
      );
      // Let the worker RPC rate window renew between workflows.
      await new Promise((resolve) => setTimeout(resolve, 10100));
      await remote.update("run", run.id, { ignoredTurnId: "old-turn" });
      assert.equal((await remote.get("run", run.id)).ignoredTurnId, "old-turn");
      assert.equal((await alice.get("run", run.id)).state, "running");
      // The saved pause budget remains usable after the old wall-clock deadline.
      await alice.update("run", run.id, {
        state: "paused",
        deadline: Date.now() - 1000,
        remainingMs: 60000,
      });
      await runner.control(run.id, "resume");
      const resumed = await alice.get("run", run.id);
      assert.equal(resumed.state, "running");
      assert(resumed.deadline > Date.now());
      await alice.update("run", run.id, {
        state: "paused",
        deadline: Date.now() - 1000,
        remainingMs: 0,
      });
      await assert.rejects(
        () => runner!.control(run.id, "resume"),
        /not active/,
      );
      await alice.update("run", run.id, {
        state: "running",
        deadline: resumed.deadline,
      });
      const current = await remote.get("run", run.id);
      const beforeEvidence = await (
        await hostedAPI(
          new Request(`${origin}/api/runs/${run.id}/revision`),
          owner,
        )
      ).json();
      const priorObjects = objects.size;
      const observed = await runner.executor.http(current, {
        url: "/api/login",
        method: "POST",
        body: "{}",
        identity: "explorer",
      });
      assert.equal(observed.observation.status, 200);
      const afterEvidence = await (
        await hostedAPI(
          new Request(`${origin}/api/runs/${run.id}/revision`),
          owner,
        )
      ).json();
      assert.equal(afterEvidence.state, "running");
      assert.notEqual(afterEvidence.revision, beforeEvidence.revision);
      await alice.query(
        "UPDATE lux_jobs SET error='Worker status changed' WHERE owner=$1 AND run_id=$2",
        [owner, run.id],
      );
      const afterWorker = await (
        await hostedAPI(
          new Request(`${origin}/api/runs/${run.id}/revision`),
          owner,
        )
      ).json();
      assert.notEqual(afterWorker.revision, afterEvidence.revision);
      const stateResponse = await hostedAPI(
        new Request(`${origin}/api/state`),
        owner,
      );
      const workspace = await stateResponse.json();
      const ledger = workspace.usage;
      assert.equal(workspace.costs, undefined);
      assert.equal(
        workspace.runs.find((item: { id: string }) => item.id === run.id)
          .snapshot,
        undefined,
      );
      assert.equal(ledger.reservedCents, 275);
      assert.equal(ledger.remainingCents, 9725);
      assert.equal(ledger.activeWorkers, 1);
      assert.equal(ledger.concurrentRuns, 2);
      const account = await (
        await hostedAPI(new Request(`${origin}/api/v1/account`), owner)
      ).json();
      assert.equal(account.reservedCents, ledger.reservedCents);
      assert.equal(account.remainingCents, ledger.remainingCents);
      assert.equal(account.limits.monthly_cents, ledger.monthlyCents);
      const detailResponse = await hostedAPI(
        new Request(`${origin}/api/runs/${run.id}`),
        owner,
      );
      const detail = await detailResponse.json();
      assert.equal(detail.sessionsStarted, 1);
      assert.equal(detail.run.actions, 1);
      assert.equal(detail.cost.model.estimatedMicros, 1324);
      assert(
        detail.cost.modelUsage.some(
          (item: { turnId: string }) => item.turnId === "metered-turn",
        ),
      );
      const directCost = await (
        await hostedAPI(new Request(`${origin}/api/runs/${run.id}/cost`), owner)
      ).json();
      assert.equal(
        directCost.model.estimatedMicros,
        detail.cost.model.estimatedMicros,
      );
      const accountCosts = await (
        await hostedAPI(new Request(`${origin}/api/account/costs`), owner)
      ).json();
      assert.equal(accountCosts.modelEstimatedMicros, 1324);
      assert.equal(
        Date.parse(detail.worker.expires_at),
        new Date(job.expires_at).getTime(),
      );
      const otherLedger = await usageLedger(bob);
      assert.equal(otherLedger.reservedCents, 0);
      assert.equal(otherLedger.remainingCents, 10000);
      assert.equal(otherLedger.activeWorkers, 0);
      assert.equal(objects.size, priorObjects + 1);
      const stored = (
        await pool.query(
          "SELECT data FROM lux_records WHERE owner=$1 AND kind='evidence' AND id=$2",
          [owner, observed.id],
        )
      ).rows[0]!.data;
      assert.equal(stored.observation.body, undefined);
      assert.deepEqual(stored.action, { method: "POST" });
      assert(stored.blob);
      assert.deepEqual(await remote.get("evidence", observed.id), observed);
      await assert.rejects(() => bob.get("evidence", observed.id), /not found/);
      await assert.rejects(
        async () =>
          remote.update("run", run.id, { sessionId: "unrelated-session" }),
        /outside this run/,
      );
      const savedObject = [...objects.entries()].at(-1)!;
      // Evidence is stored gzip-compressed and reads back unchanged.
      assert.equal(encodings.get(savedObject[0]), "gzip");
      const savedText = gunzipSync(savedObject[1]).toString();
      assert(savedObject[1].length < Buffer.byteLength(savedText));
      assert.equal(JSON.parse(savedText).id, observed.id);
      // Evidence saved before compression still reads.
      objects.set(savedObject[0], Buffer.from(savedText));
      encodings.delete(savedObject[0]);
      assert.deepEqual(await remote.get("evidence", observed.id), observed);
      // A small object must not expand past the evidence size limit.
      objects.set(savedObject[0], gzipSync(" ".repeat(5_000_000)));
      encodings.set(savedObject[0], "gzip");
      await assert.rejects(async () => remote.get("evidence", observed.id));
      objects.set(savedObject[0], Buffer.from("{}"));
      encodings.delete(savedObject[0]);
      await assert.rejects(async () => remote.get("evidence", observed.id));
      objects.set(savedObject[0], savedObject[1]);
      encodings.set(savedObject[0], "gzip");
      const detailedEvent = await remote.insert("event", {
        runId: run.id,
        message: "HTTP request recorded.",
        details: {
          tool: "http_request",
          phase: "explore",
          outcome: "recorded",
          evidenceIds: [observed.id],
        },
      });
      assert.deepEqual(
        (await remote.get("event", detailedEvent.id)).details,
        detailedEvent.details,
      );
      const safeActivity = await remote.insert("event", {
        runId: run.id,
        message: "Invalid evidence links are omitted",
        details: {
          tool: "browser",
          phase: "explore",
          outcome: "recorded",
          evidenceIds: [observed.id, randomUUID()],
        },
      });
      assert.deepEqual(safeActivity.details?.evidenceIds, [observed.id]);
      // A model can copy an evidence source ID instead of its saved record ID.
      // Its rejected proposal must not make the activity write fail with 403.
      const rejectedCall = {
        type: "function_call" as const,
        call_id: "invalid-report-evidence",
        turn_id: "explore-recovery",
        name: "candidate",
        arguments: {
          title: "Invalid login succeeds",
          severity: "medium",
          surface: "login",
          expected: "HTTP 401",
          basis: "Invalid credentials must be rejected.",
          actual: "HTTP 200",
          steps: "Send invalid credentials",
          evidenceIds: [randomUUID()],
          assertion: { field: "status", operator: "equals", value: 401 },
        },
      };
      const recoveryResult = fakeAPI.result;
      fakeAPI.result = async () => {};
      const aliasTrace = evidenceTrace(current);
      delete aliasTrace.sessionId;
      delete aliasTrace.turnId;
      delete aliasTrace.callId;
      const aliasedEvidence = await remote.insert("evidence", {
        runId: run.id,
        phase: "explore",
        kind: "http",
        contextId: observed.contextId,
        action: observed.action,
        observation: observed.observation,
        trace: aliasTrace,
      });
      const alias = aliasedEvidence.trace!.source.slice("evidence:".length);
      await runner.execute(current, {
        ...rejectedCall,
        call_id: "coverage-copied-source",
        name: "coverage",
        arguments: {
          key: "source-id",
          description: "Read invalid login response",
          status: "passed",
          evidenceIds: [alias],
        },
      });
      const copiedCoverage = (await alice.forRun("coverage", run.id)).find(
        (row) => row.key === "source-id",
      );
      assert.deepEqual(copiedCoverage?.evidenceIds, [aliasedEvidence.id]);
      await runner.execute(current, {
        ...rejectedCall,
        call_id: "coverage-invalid-source",
        name: "coverage",
        arguments: {
          key: "bad-id",
          description: "Repair an invalid reference",
          status: "passed",
          evidenceIds: [randomUUID()],
        },
      });
      assert.equal((await alice.get("run", run.id)).state, "running");
      await runner.execute(current, rejectedCall);
      assert.equal((await alice.get("run", run.id)).state, "running");
      const rejectedActivity = (await alice.forRun("event", run.id)).find(
        (event) => event.message.startsWith("Finding proposal rejected:"),
      );
      assert(rejectedActivity);
      assert.deepEqual(rejectedActivity.details?.evidenceIds, []);
      await runner.execute(current, {
        ...rejectedCall,
        call_id: "inspect-after-rejected-report",
        name: "inspect_run",
        arguments: {},
      });
      fakeAPI.result = recoveryResult;
      assert.equal((await alice.get("run", run.id)).state, "running");
      const receiptId = randomUUID(),
        receiptBody = JSON.stringify({
          runId: run.id,
          requestId: receiptId,
          method: "event",
          args: [run.id, "Exactly once event"],
        });
      const eventRequest = () =>
        fetch(`${origin}/api/worker/store`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: receiptBody,
        });
      const firstEvent = await (await eventRequest()).json();
      assert.deepEqual(await (await eventRequest()).json(), firstEvent);
      assert.equal(
        (await alice.forRun("event", run.id)).filter(
          (e) => e.message === "Exactly once event",
        ).length,
        1,
      );
      await runner.tool(current, "coverage", {
        key: "login",
        description: "Invalid login",
        status: "planned",
        evidenceIds: [observed.id],
      });
      const control = await runner.executor.http(current, {
        url: "/api/correct/login",
        method: "POST",
        body: "{}",
        identity: "control",
      });
      await runner.tool(current, "coverage", {
        key: "control",
        description: "Expected rejection",
        status: "passed",
        evidenceIds: [control.id],
      });
      const finding = (await runner.tool(current, "candidate", {
        title: "Invalid login succeeds <!here>",
        severity: "high",
        surface: "/api/login",
        expected: project.notes,
        basis: project.notes,
        actual: "HTTP 200",
        steps: "Send invalid credentials.",
        evidenceIds: [observed.id],
        assertion: { field: "status", operator: "equals", value: 401 },
      })) as RecordsFinding;
      const deliverySecret = "test-delivery-signing-secret";
      const webhookRequest = (method: string, body?: unknown) =>
        new Request(`${origin}/api/account/webhook`, {
          method,
          headers: {
            origin,
            "x-lux-csrf": csrf(owner),
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      process.env.LUX_RUNTIME = "hosted";
      await assert.rejects(
        hostedAPI(
          webhookRequest("PUT", {
            kind: "automation",
            url: webhookUrl,
            secret: deliverySecret,
          }),
          owner,
        ),
        /HTTPS/,
      );
      await assert.rejects(
        hostedAPI(
          webhookRequest("PUT", {
            kind: "slack",
            url: "https://example.com/services/team/channel/secret",
          }),
          owner,
        ),
        /Slack/,
      );
      process.env.LUX_RUNTIME = "local";
      const webhookSaved = await hostedAPI(
        webhookRequest("PUT", {
          kind: "automation",
          url: webhookUrl,
          secret: deliverySecret,
        }),
        owner,
      );
      const webhookState = await webhookSaved.json();
      assert.equal(webhookState.configured, true);
      assert.equal(webhookState.kind, "automation");
      assert.equal(webhookState.target, new URL(webhookUrl).host);
      assert.match(webhookState.updatedAt, /^\d{4}-/);
      const testRequest = () =>
        new Request(`${origin}/api/account/webhook/test`, {
          method: "POST",
          headers: { origin, "x-lux-csrf": csrf(owner) },
        });
      await assert.rejects(
        hostedAPI(testRequest(), owner, {
          id: "read-only",
          owner,
          scopes: ["read"],
        }),
        /permit/,
      );
      assert.equal((await hostedAPI(testRequest(), owner)).status, 200);
      assert.equal(JSON.parse(webhookRequests[0]!.body).type, "webhook.test");
      await assert.rejects(hostedAPI(testRequest(), owner), /Wait one minute/);
      webhookRequests.length = 0;
      const notificationAgent = await alice.insert(
        "agent",
        agentSchema.parse({
          ...agent,
          name: "Notification check",
          intervalMinutes: 60,
          maxScheduledRuns: 1,
          notificationEvents: ["run.failed", "schedule.completed"],
        }),
      );
      const notificationRun = await alice.insert("run", {
        ...run,
        agentId: notificationAgent.id,
        snapshot: { agent: notificationAgent, project },
        state: "running",
        scheduled: true,
      });
      await alice.update("agent", notificationAgent.id, {
        intervalMinutes: 0,
        scheduledRunsTotal: 1,
        scheduleDisabledReason: "Total scheduled run limit reached.",
      });
      await alice.update("run", notificationRun.id, { state: "failed" });
      assert.equal(await deliverPendingWebhooks(2), 2);
      assert.deepEqual(
        webhookRequests.map((item) => JSON.parse(item.body).type).sort(),
        ["run.failed", "schedule.completed"],
      );
      assert(webhookRequests.every((item) => JSON.parse(item.body).summary));
      await alice.update("run", notificationRun.id, { state: "failed" });
      assert.equal(await deliverPendingWebhooks(2), 0);
      webhookRequests.length = 0;
      await queueCostAlert(alice, "2026-09", 1, 11000);
      assert.equal(await deliverPendingWebhooks(1), 1);
      assert.equal(JSON.parse(webhookRequests[0]!.body).type, "cost.threshold");
      assert.equal(
        JSON.parse(webhookRequests[0]!.body).cost.estimatedMicros,
        11000,
      );
      webhookRequests.length = 0;
      await alice.query(
        "DELETE FROM lux_records WHERE owner=$1 AND id=ANY($2::uuid[])",
        [owner, [notificationRun.id, notificationAgent.id]],
      );
      const encryptedWebhook = (
        await pool.query(
          "SELECT target_box,secret_box FROM lux_webhooks WHERE owner=$1",
          [owner],
        )
      ).rows[0]!;
      assert(!JSON.stringify(encryptedWebhook).includes(deliverySecret));
      assert(!JSON.stringify(encryptedWebhook).includes(webhookUrl));
      // Synthetic JPEG marker bytes test private transport and report selection.
      assert.equal(await alice.screenshotBytes(run.id), 0);
      await assert.rejects(() => bob.screenshotBytes(run.id), /not found/);
      const shot = await remote.insert("evidence", {
        runId: run.id,
        phase: "explore",
        kind: "browser",
        contextId: randomUUID(),
        action: { action: "screenshot" },
        observation: {
          url: target.origin + "/login",
          screenshot: { mediaType: "image/jpeg", data: "/9j/2Q==" },
        },
      });
      assert.equal(await remote.screenshotBytes(run.id), 4);
      await assert.rejects(async () =>
        remote.screenshotBytes(notificationRun.id),
      );
      const { id: _shotId, createdAt: _shotCreated, ...shotInput } = shot;
      // Twelve large screenshots leave the run just under its 25 MB budget.
      const largeShot = {
        ...shotInput,
        observation: {
          ...shotInput.observation,
          screenshot: {
            mediaType: "image/jpeg" as const,
            data: "/9j/" + "A".repeat(2_600_000),
          },
        },
      };
      for (let i = 0; i < 12; i++) await remote.insert("evidence", largeShot);
      const nearBudget = await remote.screenshotBytes(run.id);
      assert(nearBudget < RUN_SCREENSHOT_BUDGET_BYTES);
      const objectCount = objects.size;
      const finalSlots = await Promise.allSettled([
        remote.insert("evidence", largeShot),
        remote.insert("evidence", largeShot),
      ]);
      assert.equal(
        finalSlots.filter((result) => result.status === "fulfilled").length,
        1,
      );
      assert.match(
        String(
          finalSlots.find((result) => result.status === "rejected")?.reason,
        ),
        /25 MB screenshot budget/,
      );
      assert.equal(objects.size, objectCount + 1);
      assert.equal(
        await remote.screenshotBytes(run.id),
        nearBudget + (nearBudget - 4) / 12,
      );
      const shotMetadata = (await alice.forRun("evidence", run.id, false)).find(
        (e) => e.id === shot.id,
      )!;
      assert.equal(shotMetadata.observation.hasScreenshot, true);
      assert.equal(shotMetadata.observation.screenshot, undefined);
      const selection = {
        attachments: [
          { evidenceId: observed.id, kind: "network" },
          { evidenceId: shot.id, kind: "screenshot" },
        ],
      };
      const attachmentRequest = (
        method: string,
        suffix: string,
        body?: unknown,
      ) =>
        new Request(`${origin}/api/v1/findings/${finding.id}/${suffix}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      await assert.rejects(
        hostedAPI(attachmentRequest("PUT", "attachments", selection), owner, {
          id: "test",
          owner,
          scopes: ["read"],
        }),
        /permit/,
      );
      await assert.rejects(
        hostedAPI(attachmentRequest("GET", "report"), "bob", {
          id: "test",
          owner: "bob",
          scopes: ["read"],
        }),
        /not found/,
      );
      const selectedResponse = await hostedAPI(
        attachmentRequest("PUT", "attachments", selection),
        owner,
        { id: "test", owner, scopes: ["write"] },
      );
      assert.equal(selectedResponse.status, 200);
      const findingResponse = await hostedAPI(
        attachmentRequest("GET", "report"),
        owner,
        { id: "test", owner, scopes: ["read"] },
      );
      const report = await findingResponse.json();
      assert.equal(report.attachments.length, 2);
      assert.equal(report.attachments[1].data, "/9j/2Q==");
      const previewRequest = new Request(
        `${origin}/api/v1/evidence/${shot.id}/screenshot`,
      );
      await assert.rejects(
        hostedAPI(previewRequest, "bob", {
          id: "test",
          owner: "bob",
          scopes: ["read"],
        }),
        /not found/,
      );
      const preview = await hostedAPI(previewRequest, owner, {
        id: "test",
        owner,
        scopes: ["read"],
      });
      assert.equal(
        preview.headers.get("cache-control"),
        "private, max-age=300",
      );
      assert.equal(preview.headers.get("content-type"), "image/jpeg");
      assert.deepEqual(
        Buffer.from(await preview.arrayBuffer()),
        Buffer.from("/9j/2Q==", "base64"),
      );
      assert.equal(report.attachments[0].status, 200);
      assert.equal(report.attachments[0].body, undefined);
      assert.equal(report.evidence, undefined);
      assert.equal(report.run, undefined);
      await assert.rejects(
        async () =>
          remote.update("finding", finding.id, { reportAttachments: [] }),
        /immutable/,
      );
      await remote.update("run", run.id, {
        phase: "verify",
        state: "verifying",
        sessionId: undefined,
      });
      assert.equal(
        (await remote.get("run", run.id)).sessionId,
        undefined,
        "Undefined fields must clear across JSON transport.",
      );
      const verification = await remote.get("run", run.id);
      const replay = await runner.executor.http(verification, {
        url: "/api/login",
        method: "POST",
        body: "{}",
        identity: "verifier",
      });
      await alice.update("agent", agent.id, {
        intervalMinutes: 60,
        nextRunAt: Date.now() + 3600000,
        stopOnFinding: true,
      });
      await runner.tool(verification, "verdict", {
        decision: "confirmed",
        knownFindingsRevision: (await remote.knownFindings(run.id, {}))
          .revision,
        explanation: "Fresh execution returns 200 instead of 401.",
        actual: "The fresh request returned HTTP 200.",
        steps: "Send invalid credentials from a fresh identity.",
        evidenceIds: [replay.id],
      });
      const confirmedFinding = await alice.get("finding", finding.id);
      assert.equal(confirmedFinding.status, "confirmed");
      assert.equal((await alice.get("agent", agent.id)).intervalMinutes, 0);
      assert.match(
        (await alice.get("agent", agent.id)).scheduleDisabledReason!,
        /a bug was found/,
      );
      await alice.update("agent", agent.id, { stopOnFinding: false });
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS count FROM lux_webhook_deliveries WHERE owner=$1 AND finding_id=$2",
            [owner, finding.id],
          )
        ).rows[0]!.count,
        1,
      );
      await assert.rejects(
        async () =>
          remote.update("finding", finding.id, { status: "confirmed" }),
        /finalizeFinding/,
      );
      await assert.rejects(
        async () => remote.update("finding", finding.id, { evidenceIds: [] }),
        /immutable/,
      );
      const known = await remote.knownFindings(run.id, {
        findingId: finding.id,
      });
      assert.equal(known.findings[0]!.id, finding.id);
      assert(!JSON.stringify(known).includes("private-test-value"));
      await assert.rejects(remote.knownFindings(randomUUID(), {}), /Wrong run/);
      await assert.rejects(
        async () => remote.searchFindingRoots(project.id, {}),
        /Unsupported/,
      );
      await remote.finalizeFinding(run.id, {
        decision: "confirmed",
        explanation: "Replay of saved verdict",
        evidenceIds: [replay.id],
        knownFindingsRevision: known.revision,
      });
      assert.equal(await deliverPendingWebhooks(), 1);
      assert.equal(webhookRequests.length, 1);
      const deliveredWebhook = webhookRequests[0]!;
      const deliveredBody = JSON.parse(deliveredWebhook.body);
      assert.equal(deliveredBody.type, "finding.confirmed");
      assert.equal(deliveredBody.finding.id, finding.id);
      const { slug } = (
        await alice.query("SELECT lux_workspace_slug($1) AS slug", [
          alice.owner,
        ])
      ).rows[0];
      assert(slug && confirmedFinding.code);
      assert.equal(
        deliveredBody.finding.url,
        `${origin}/${slug}/finding/${confirmedFinding.code}`,
      );
      assert.equal(deliveredBody.finding.reproduction, confirmedFinding.steps);
      assert.equal(
        deliveredBody.finding.reproduction,
        "Send invalid credentials from a fresh identity.",
      );
      assert.equal(
        deliveredWebhook.headers["x-lux-delivery"],
        deliveredBody.id,
      );
      const timestamp = String(deliveredWebhook.headers["x-lux-timestamp"]);
      assert.equal(
        deliveredWebhook.headers["x-lux-signature"],
        `sha256=${createHmac("sha256", deliverySecret)
          .update(`${timestamp}.${deliveredWebhook.body}`)
          .digest("hex")}`,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS count FROM lux_webhook_deliveries WHERE owner=$1 AND finding_id=$2",
            [owner, finding.id],
          )
        ).rows[0]!.count,
        1,
      );
      const returnedBug = await alice.insert("finding", {
        ...confirmedFinding,
        status: "duplicate",
        duplicateOf: finding.id,
        duplicateReason: "Same independently reproduced failure after a fix",
        regressionOf: finding.id,
      });
      await queueReportedFinding(alice, returnedBug);
      await queueReportedFinding(alice, returnedBug);
      assert.equal(await deliverPendingWebhooks(), 1);
      const reopenedPayload = JSON.parse(webhookRequests.at(-1)!.body);
      assert.equal(reopenedPayload.type, "finding.reopened");
      assert.equal(reopenedPayload.finding.id, finding.id);
      assert.equal(reopenedPayload.finding.occurrenceId, returnedBug.id);
      const groupingRequest = (duplicateOf: string | null) =>
        new Request(`${origin}/api/v1/findings/${returnedBug.id}/group`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            duplicateOf,
            reason: "Owner reviewed the original reports",
          }),
        });
      await assert.rejects(
        hostedAPI(groupingRequest(null), owner, {
          id: "read-only",
          owner,
          scopes: ["read"],
        }),
        /permit/,
      );
      await assert.rejects(
        hostedAPI(groupingRequest(null), bob.owner, {
          id: "other-owner",
          owner: bob.owner,
          scopes: ["write"],
        }),
        /not found/,
      );
      assert.equal(
        (
          await hostedAPI(groupingRequest(null), owner, {
            id: "writer",
            owner,
            scopes: ["write"],
          })
        ).status,
        200,
      );
      assert.equal(
        (await alice.get("finding", returnedBug.id)).status,
        "confirmed",
      );
      assert.equal(
        (
          await hostedAPI(groupingRequest(finding.id), owner, {
            id: "writer",
            owner,
            scopes: ["write"],
          })
        ).status,
        200,
      );
      assert.equal(
        (await alice.get("finding", returnedBug.id)).duplicateOf,
        finding.id,
      );
      assert.equal(
        await deliverPendingWebhooks(),
        0,
        "A grouping correction must not send a new bug notification",
      );
      // Duplicates must leave room for another verifier, but sessions stay bounded.
      const beforeSessions = await alice.get("run", run.id);
      const extraAttempts = Array.from({ length: 100 }, () => randomUUID());
      const nextAttempt = randomUUID();
      await pool.query(
        "INSERT INTO lux_session_attempts SELECT $1, unnest($2::uuid[])",
        [run.id, extraAttempts.slice(0, 2)],
      );
      await alice.update("run", run.id, {
        snapshot: {
          ...beforeSessions.snapshot,
          agent: {
            ...beforeSessions.snapshot.agent,
            maxFindings: 1,
          },
        },
        sessionId: undefined,
        sessionCreating: true,
        sessionAttempt: nextAttempt,
      });
      assert(
        (await rpc<{ id: string }>("provider", "create", [run.id, nextAttempt]))
          .id,
      );
      // A run can start at most MAX_RUN_SESSIONS sessions.
      await pool.query(
        "INSERT INTO lux_session_attempts SELECT $1, unnest($2::uuid[])",
        [run.id, extraAttempts.slice(2)],
      );
      const deniedAttempt = randomUUID();
      await alice.update("run", run.id, {
        sessionId: undefined,
        sessionCreating: true,
        sessionAttempt: deniedAttempt,
      });
      await assert.rejects(
        rpc("provider", "create", [run.id, deniedAttempt]),
        /verification session limit/,
      );
      await pool.query(
        "DELETE FROM lux_session_attempts WHERE run_id=$1 AND attempt_id=ANY($2::uuid[])",
        [run.id, [...extraAttempts, nextAttempt]],
      );
      await alice.update("run", run.id, {
        snapshot: beforeSessions.snapshot,
        sessionId: beforeSessions.sessionId,
        sessionCreating: beforeSessions.sessionCreating,
        sessionAttempt: beforeSessions.sessionAttempt,
        verifierSessionIds: beforeSessions.verifierSessionIds,
      });
      const beforeProviderNotifications = await alice.get("run", run.id);
      const providerCases = [
        {
          input: {
            kind: "slack",
            url: "https://hooks.slack.com/services/team/channel/secret",
          },
          target: "https://hooks.slack.com/services/team/channel/secret",
        },
        {
          input: {
            kind: "discord",
            url: "https://discord.com/api/webhooks/123456/secret",
          },
          target: "https://discord.com/api/webhooks/123456/secret",
        },
        {
          input: {
            kind: "github",
            repository: "example/lux-events",
            token: "github_pat_test_value_1234567890",
          },
          target: "https://api.github.com/repos/example/lux-events/dispatches",
        },
      ] as const;
      for (const provider of providerCases) {
        await hostedAPI(webhookRequest("DELETE"), owner);
        await hostedAPI(webhookRequest("PUT", provider.input), owner);
        if (
          provider.input.kind === "slack" ||
          provider.input.kind === "discord"
        ) {
          const mentionId =
            provider.input.kind === "slack"
              ? "U012AB3CD"
              : "123456789012345678";
          const mentionRequest = (value: string | null) =>
            new Request(`${origin}/api/account/webhook/mention`, {
              method: "PUT",
              headers: {
                origin,
                "x-lux-csrf": csrf(owner),
                "content-type": "application/json",
              },
              body: JSON.stringify({ mentionId: value }),
            });
          await assert.rejects(
            hostedAPI(mentionRequest("@everyone"), owner),
            /valid .* ID/,
          );
          let testBody = "";
          const testSend: typeof safeRequest = async (_url, options) => {
            testBody = String(options.body);
            return {
              status: 204,
              headers: {},
              bytes: Buffer.alloc(0),
              cookies: [],
            };
          };
          assert.deepEqual(await sendTestWebhook(alice, testSend), {
            sent: true,
          });
          assert.doesNotMatch(testBody, /<@/);
          await assert.rejects(
            sendTestWebhook(alice, testSend),
            /Wait one minute/,
          );
          assert.equal(
            (await (await hostedAPI(mentionRequest(mentionId), owner)).json())
              .mentionId,
            mentionId,
          );
          await alice.query(
            "UPDATE lux_webhooks SET last_test_at=NULL WHERE owner=$1",
            [owner],
          );
          assert.deepEqual(await sendTestWebhook(alice, testSend), {
            sent: true,
          });
          assert.match(testBody, new RegExp(`<@${mentionId}>`));
          assert.equal(
            (await (await hostedAPI(mentionRequest(null), owner)).json())
              .mentionId,
            undefined,
          );
          await hostedAPI(mentionRequest(mentionId), owner);
        }
        await queueReportedFinding(alice, confirmedFinding);
        assert.equal(
          (
            await pool.query(
              `SELECT count(*)::int AS count FROM lux_webhook_deliveries d
               JOIN lux_webhooks w ON w.id=d.webhook_id
               WHERE d.owner=$1 AND d.finding_id=$2 AND d.status='pending'`,
              [owner, finding.id],
            )
          ).rows[0]!.count,
          1,
        );
        if (provider.input.kind === "discord") {
          assert.equal(
            await deliverPendingWebhooks(1, Date.now() + 10000, async () => {
              assert.fail("Discord findings wait until the run finishes");
            }),
            0,
          );
          await alice.update("run", run.id, {
            state: "completed",
            completedAt: new Date().toISOString(),
          });
        }
        let sent:
          | {
              url: string;
              options: Parameters<typeof safeRequest>[1];
            }
          | undefined;
        const providerDelivery = await deliverPendingWebhooks(
          1,
          Date.now() + 10000,
          async (url, options) => {
            sent = { url, options };
            return {
              status: 204,
              headers: {},
              bytes: Buffer.alloc(0),
              cookies: [],
            };
          },
        );
        const providerDeliveryState = (
          await pool.query(
            "SELECT status,last_error FROM lux_webhook_deliveries WHERE owner=$1 ORDER BY created_at DESC LIMIT 1",
            [owner],
          )
        ).rows[0];
        assert.equal(
          providerDelivery,
          1,
          JSON.stringify(providerDeliveryState),
        );
        assert(sent);
        assert.equal(
          sent.url,
          provider.input.kind === "discord"
            ? `${provider.target}?with_components=true`
            : provider.target,
        );
        const providerBody = JSON.parse(String(sent.options.body));
        if (provider.input.kind === "slack") {
          assert.equal(
            providerBody.text.split("\n").at(-1),
            deliveredBody.finding.url,
          );
          assert.match(providerBody.text, /<@U012AB3CD>/);
          assert.match(providerBody.text, /&lt;!here&gt;/);
          assert.equal(providerBody.blocks[0].type, "section");
          assert.equal(
            providerBody.blocks[0].text.text,
            `*<${deliveredBody.finding.url}|Bug found>*`,
          );
          assert.equal(providerBody.unfurl_links, false);
          assert.equal(providerBody.unfurl_media, false);
        }
        if (provider.input.kind === "discord") {
          assert.equal(providerBody.flags, 32768);
          assert.equal(providerBody.components[0].type, 10);
          assert.match(
            providerBody.components[0].content,
            /Invalid login succeeds/,
          );
          assert.equal(
            providerBody.components[1].components[0].label,
            "View evidence",
          );
          assert.equal(
            providerBody.components[1].components[0].url,
            deliveredBody.finding.url,
          );
          assert.deepEqual(providerBody.allowed_mentions, {
            parse: [],
            users: ["123456789012345678"],
          });
        }
        if (provider.input.kind === "github") {
          assert.equal(providerBody.event_type, "lux_finding_confirmed");
          assert.equal(providerBody.client_payload.finding.id, finding.id);
          assert.equal(
            providerBody.client_payload.finding.url,
            `${origin}/#finding/${finding.id}`,
          );
          const payload = JSON.stringify(providerBody.client_payload);
          assert(!payload.includes(slug));
          assert(!payload.includes(confirmedFinding.code));
          assert.equal(
            sent.options.headers?.authorization,
            `Bearer ${provider.input.token}`,
          );
        }

        // A suspected report must notify once, keep its status, update history,
        // and stop a requested schedule without a verification assertion.
        await alice.update("agent", agent.id, {
          stopOnFinding: true,
          intervalMinutes: 60,
        });
        const revisionBefore =
          (await alice.get("project", project.id)).findingRevision || 0;
        const suspected = await alice.insert("finding", {
          runId: run.id,
          projectId: project.id,
          title: "Suspected editor issue",
          severity: "medium",
          surface: finding.surface,
          expected: "Saved content remains after reload",
          basis: "Ordinary user expectation; not independently verified",
          actual: "Saved content is absent",
          steps: "Save and reload the document",
          evidenceIds: finding.evidenceIds,
          fingerprint: "suspected-" + provider.input.kind,
          status: "suspected",
        });
        assert.equal(
          (await alice.get("project", project.id)).findingRevision,
          revisionBefore + 1,
        );
        assert.equal((await alice.get("agent", agent.id)).intervalMinutes, 0);
        await queueReportedFinding(alice, suspected);
        let suspectedBody = "";
        assert.equal(
          await deliverPendingWebhooks(
            1,
            Date.now() + 10000,
            async (_url, options) => {
              suspectedBody = String(options.body);
              return {
                status: 204,
                headers: {},
                bytes: Buffer.alloc(0),
                cookies: [],
              };
            },
          ),
          1,
        );
        assert(suspectedBody.includes(suspected.title));
        assert.doesNotMatch(suspectedBody, /finding.confirmed/);
        if (provider.input.kind === "github") {
          const payload = JSON.parse(suspectedBody);
          assert.equal(payload.event_type, "lux_finding_suspected");
          assert.equal(payload.client_payload.finding.status, "suspected");
        }
        assert.equal(
          (
            await pool.query(
              "SELECT count(*)::int AS count FROM lux_webhook_deliveries WHERE owner=$1 AND finding_id=$2",
              [owner, suspected.id],
            )
          ).rows[0].count,
          1,
        );
      }
      await hostedAPI(webhookRequest("DELETE"), owner);
      await hostedAPI(webhookRequest("PUT", providerCases[0].input), owner);
      await hostedAPI(webhookRequest("PUT", providerCases[1].input), owner);
      const both = await (
        await hostedAPI(
          new Request(`${origin}/api/account/webhooks`, { method: "GET" }),
          owner,
        )
      ).json();
      assert.deepEqual(
        both.map((entry: { kind: string }) => entry.kind),
        ["discord", "slack"],
      );
      assert(!JSON.stringify(both).includes("/services/team/channel/secret"));
      for (const [kind, mentionId] of [
        ["slack", "U012AB3CD"],
        ["discord", "123456789012345678"],
      ] as const) {
        await hostedAPI(
          new Request(`${origin}/api/account/webhook/mention`, {
            method: "PUT",
            headers: {
              origin,
              "x-lux-csrf": csrf(owner),
              "content-type": "application/json",
            },
            body: JSON.stringify({ kind, mentionId }),
          }),
          owner,
        );
      }
      const choices = await (
        await hostedAPI(
          new Request(`${origin}/api/account/webhooks`, { method: "GET" }),
          owner,
        )
      ).json();
      assert.deepEqual(
        choices.map((entry: { kind: string; mentionId?: string }) => [
          entry.kind,
          entry.mentionId,
        ]),
        [
          ["discord", "123456789012345678"],
          ["slack", "U012AB3CD"],
        ],
      );
      await queueReportedFinding(alice, confirmedFinding);
      const queued = await pool.query(
        `SELECT d.id,w.kind FROM lux_webhook_deliveries d
         JOIN lux_webhooks w ON w.id=d.webhook_id
         WHERE d.owner=$1 AND d.finding_id=$2 AND d.status='pending'`,
        [owner, finding.id],
      );
      assert.equal(queued.rowCount, 2);
      assert.notEqual(queued.rows[0]!.id, queued.rows[1]!.id);
      const bothTargets: string[] = [];
      assert.equal(
        await deliverPendingWebhooks(2, Date.now() + 10000, async (url) => {
          bothTargets.push(url);
          return {
            status: 204,
            headers: {},
            bytes: Buffer.alloc(0),
            cookies: [],
          };
        }),
        2,
      );
      assert.deepEqual(
        bothTargets.sort(),
        providerCases
          .slice(0, 2)
          .map((provider) =>
            provider.input.kind === "discord"
              ? `${provider.target}?with_components=true`
              : provider.target,
          )
          .sort(),
      );
      await hostedAPI(
        new Request(`${origin}/api/account/webhook?kind=slack`, {
          method: "DELETE",
          headers: { origin, "x-lux-csrf": csrf(owner) },
        }),
        owner,
      );
      assert.deepEqual(
        (
          await alice.query("SELECT kind FROM lux_webhooks WHERE owner=$1", [
            owner,
          ])
        ).rows.map((row) => row.kind),
        ["discord"],
      );
      await hostedAPI(webhookRequest("DELETE"), owner);
      await hostedAPI(
        webhookRequest("PUT", {
          kind: "automation",
          url: webhookUrl,
          secret: deliverySecret,
        }),
        owner,
      );
      await queueReportedFinding(alice, confirmedFinding);
      let firstDeliveryId = "";
      assert.equal(
        await deliverPendingWebhooks(
          1,
          Date.now() + 10000,
          async (_url, options) => {
            firstDeliveryId = String(options.headers?.["x-lux-delivery"]);
            return {
              status: 503,
              headers: {},
              bytes: Buffer.alloc(0),
              cookies: [],
            };
          },
        ),
        0,
      );
      const retrying = (
        await pool.query(
          "SELECT status,attempts FROM lux_webhook_deliveries WHERE owner=$1 AND status='pending' ORDER BY created_at DESC LIMIT 1",
          [owner],
        )
      ).rows[0]!;
      assert.deepEqual(retrying, { status: "pending", attempts: 1 });
      await pool.query(
        "UPDATE lux_webhook_deliveries SET next_attempt_at=now() WHERE owner=$1 AND status='pending'",
        [owner],
      );
      let retriedDeliveryId = "";
      assert.equal(
        await deliverPendingWebhooks(
          1,
          Date.now() + 10000,
          async (_url, options) => {
            retriedDeliveryId = String(options.headers?.["x-lux-delivery"]);
            return {
              status: 204,
              headers: {},
              bytes: Buffer.alloc(0),
              cookies: [],
            };
          },
        ),
        1,
      );
      assert.equal(retriedDeliveryId, firstDeliveryId);
      await hostedAPI(
        webhookRequest("PUT", {
          kind: "automation",
          url: webhookUrl,
          secret: deliverySecret,
        }),
        owner,
      );
      await queueReportedFinding(alice, confirmedFinding);
      await deliverPendingWebhooks(1, Date.now() + 10000, async () => ({
        status: 400,
        headers: {},
        bytes: Buffer.alloc(0),
        cookies: [],
      }));
      assert.deepEqual(
        (
          await pool.query(
            "SELECT status,attempts FROM lux_webhook_deliveries WHERE owner=$1 ORDER BY created_at DESC LIMIT 1",
            [owner],
          )
        ).rows[0],
        { status: "failed", attempts: 1 },
      );
      await hostedAPI(
        webhookRequest("PUT", {
          kind: "automation",
          url: webhookUrl,
          secret: deliverySecret,
        }),
        owner,
      );
      await queueReportedFinding(alice, confirmedFinding);
      let boundedAttempts = 0;
      for (let attempt = 0; attempt < 5; attempt++) {
        await pool.query(
          "UPDATE lux_webhook_deliveries SET next_attempt_at=now() WHERE owner=$1 AND status='pending'",
          [owner],
        );
        await deliverPendingWebhooks(1, Date.now() + 10000, async () => {
          boundedAttempts++;
          return {
            status: 503,
            headers: {},
            bytes: Buffer.alloc(0),
            cookies: [],
          };
        });
      }
      assert.deepEqual(
        (
          await pool.query(
            "SELECT status,attempts FROM lux_webhook_deliveries WHERE owner=$1 ORDER BY created_at DESC LIMIT 1",
            [owner],
          )
        ).rows[0],
        { status: "failed", attempts: 5 },
      );
      await deliverPendingWebhooks(1, Date.now() + 10000, async () => {
        boundedAttempts++;
        return {
          status: 204,
          headers: {},
          bytes: Buffer.alloc(0),
          cookies: [],
        };
      });
      assert.equal(boundedAttempts, 5);
      await hostedAPI(webhookRequest("DELETE"), owner);
      const deliveryCount = (
        await pool.query(
          "SELECT count(*)::int AS count FROM lux_webhook_deliveries WHERE owner=$1",
          [owner],
        )
      ).rows[0]!.count;
      await queueReportedFinding(alice, confirmedFinding);
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS count FROM lux_webhook_deliveries WHERE owner=$1",
            [owner],
          )
        ).rows[0]!.count,
        deliveryCount,
      );
      // Restore this shared historical fixture without permitting an illegal
      // terminal-to-running transition in the application lifecycle.
      await pool.query(
        "UPDATE lux_records SET data=$3::jsonb WHERE owner=$1 AND kind='run' AND id=$2",
        [owner, run.id, JSON.stringify(beforeProviderNotifications)],
      );
      process.env.LUX_RUNTIME = "hosted";
      const coverage = await alice.forRun("coverage", run.id);
      assert.equal(coverage.find((c) => c.key === "login")!.status, "bug");
      assert.deepEqual(coverage.find((c) => c.key === "login")!.evidenceIds, [
        observed.id,
        replay.id,
      ]);
      assert.equal(coverage.find((c) => c.key === "control")!.status, "passed");
      await assert.rejects(
        async () =>
          remote.update("finding", finding.id, {
            expected: "Changed expectation",
          }),
        /immutable/,
      );
      // Concurrent actions are each counted once, with no action limit.
      const actionsBefore = (await alice.get("run", run.id)).actions;
      const reservations = await Promise.allSettled(
        Array.from({ length: 5 }, async () =>
          remote.reserveAction(run.id, false),
        ),
      );
      assert.equal(
        reservations.filter((r) => r.status === "fulfilled").length,
        5,
      );
      assert.equal((await alice.get("run", run.id)).actions, actionsBefore + 5);
      await command(alice, run.id, "pause");
      await assert.rejects(
        async () => remote.reserveAction(run.id, false),
        /limit|paused/,
      );
      await remote.update("run", run.id, { state: "running" });
      assert.equal((await alice.get("run", run.id)).state, "pausing");
      await command(alice, run.id, "stop");
      await remote.update("run", run.id, { state: "verifying" });
      assert.equal((await alice.get("run", run.id)).state, "stopping");
      await runner.step(run.id);
      assert.equal((await alice.get("run", run.id)).state, "stopped");
      class FakeWorkers implements WorkerHost {
        async list() {
          return this.machine ? [this.machine] : [];
        }
        async create(): Promise<never> {
          assert.fail("This check must not create a worker.");
        }
        machine: WorkerMachine | null = {
          id: "test-machine",
          name: `lux-${run.id}`,
          state: "started",
          config: {
            metadata: { lux_run: run.id, lux_attempt: job.attempt_id },
          },
        };
        async get(_id: string) {
          return this.machine;
        }
        async destroy(machine: WorkerMachine, id: string, attempt: string) {
          assert.equal(machine.config.metadata?.lux_run, id);
          assert.equal(machine.config.metadata?.lux_attempt, attempt);
          this.machine = null;
        }
      }
      // No live model session is needed for the retirement check.
      await alice.update("run", run.id, {
        sessionId: undefined,
        explorerSessionId: undefined,
        verifierSessionIds: [],
      });
      const fakeWorkers = new FakeWorkers();
      let entered!: () => void;
      let release!: () => void;
      const reading = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const proceed = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      fakeWorkers.get = async () => {
        reads++;
        if (reads === 1) {
          entered();
          await proceed;
        }
        return fakeWorkers.machine;
      };
      const retiring = dispatch(fakeWorkers, fakeAPI);
      await reading;
      try {
        assert.deepEqual(await dispatch(fakeWorkers, fakeAPI), {
          processed: 0,
        });
        assert.equal(
          reads,
          1,
          "Concurrent dispatch must not read stale worker state",
        );
        const held = await pool.query(
          "SELECT a.xact_start FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE l.locktype='advisory' AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND l.classid=((hashtextextended('lux-dispatch',0)>>32)&4294967295)::oid AND l.objid=(hashtextextended('lux-dispatch',0)&4294967295)::oid",
        );
        assert.equal(held.rowCount, 1);
        assert(
          held.rows[0].xact_start,
          "Dispatch must pin the pooled database backend with a transaction",
        );
      } finally {
        release();
        await retiring;
      }
      assert.equal(fakeWorkers.machine, null);
      // Due records outside their window, or over their cap, must not queue work.
      const runCount = (await alice.list("run")).length;
      const today = new Date().getUTCDay();
      await alice.update("agent", agent.id, {
        intervalMinutes: 60,
        nextRunAt: 1,
        lastScheduledRunAt: 1,
        scheduleWindow: {
          days: [(today + 1) % 7],
          start: "00:00",
          end: "24:00",
          maxRunsPerMonth: 30,
        },
      });
      await dispatch(fakeWorkers);
      assert.equal((await alice.list("run")).length, runCount);
      await alice.update("agent", agent.id, {
        nextRunAt: 1,
        scheduleWindow: {
          days: [0, 1, 2, 3, 4, 5, 6],
          start: "00:00",
          end: "24:00",
          maxRunsPerMonth: 1,
        },
      });
      await dispatch(fakeWorkers);
      assert.equal((await alice.list("run")).length, runCount);
      assert.equal((await alice.get("agent", agent.id)).scheduledRuns, 1);
      await alice.update("agent", agent.id, { intervalMinutes: 0 });
      assert.equal(
        (
          await pool.query("SELECT state FROM lux_jobs WHERE run_id=$1", [
            run.id,
          ])
        ).rows[0]!.state,
        "retired",
      );
      await assert.rejects(
        async () => remote.get("run", run.id),
        /authorization/,
      );
      assert.equal(
        (
          await pool.query("SELECT cents FROM lux_usage WHERE owner=$1", [
            owner,
          ])
        ).rows[0]!.cents,
        (await usageLedger(alice)).usedCents,
        "Retirement settles actual time; rejected duplicate admission adds no usage.",
      );
      // A creation response can disappear after the host has created the machine.
      // Reconcile the existing machine; never submit a second create request.
      const second = await enqueue(alice, agent.id);
      assert.equal(second.billing?.mode, "customer_key");
      assert.equal(second.billing?.modelPayer, "customer");
      assert.equal(second.billing?.markupPercent, 0);
      assert(second.billing?.modelPrice.version);
      class LostCreateWorkers implements WorkerHost {
        machines: WorkerMachine[] = [];
        creates = 0;
        async create(
          id: string,
          attempt: string,
          runToken: string,
          _expires: number,
        ): Promise<WorkerMachine> {
          this.creates++;
          assert(runToken && runToken !== process.env.OPENAI_API_KEY);
          this.machines.push({
            id: "lost-response-machine",
            name: `lux-${id}`,
            state: "started",
            config: { metadata: { lux_run: id, lux_attempt: attempt } },
          });
          throw new Error("Response lost after creation.");
        }
        async list() {
          return this.machines;
        }
        async get(id: string) {
          return this.machines.find((m) => m.id === id) || null;
        }
        async destroy(machine: WorkerMachine, id: string, attempt: string) {
          assert.equal(machine.config.metadata?.lux_run, id);
          assert.equal(machine.config.metadata?.lux_attempt, attempt);
          this.machines = [];
        }
      }
      const lostWorkers = new LostCreateWorkers();
      const legacyJob = (
        await pool.query("SELECT * FROM lux_jobs WHERE run_id=$1", [second.id])
      ).rows[0];
      await assert.rejects(
        lostWorkers.create(
          second.id,
          legacyJob.attempt_id,
          unseal(legacyJob.token_box, second.id),
          Date.now() + 60000,
        ),
      );
      await pool.query(
        "UPDATE lux_jobs SET state='launching',started_at=now() WHERE run_id=$1",
        [second.id],
      );
      await dispatch(lostWorkers, fakeAPI);
      assert.equal(lostWorkers.creates, 1);
      assert.equal(
        (
          await pool.query("SELECT machine_id FROM lux_jobs WHERE run_id=$1", [
            second.id,
          ])
        ).rows[0].machine_id,
        "lost-response-machine",
      );
      await alice.update("run", second.id, {
        sessionId: "provider-down-session",
      });
      await pool.query(
        "UPDATE lux_jobs SET expires_at=now()-interval '1 second' WHERE run_id=$1",
        [second.id],
      );
      class DownAPI extends FakeAPI {
        override async cancel(_id: string): Promise<void> {
          assert.equal(
            lostWorkers.machines.length,
            0,
            "Machine removal must precede model cancellation.",
          );
          throw new Error("Provider unavailable.");
        }
      }
      await dispatch(lostWorkers, new DownAPI("test"));
      assert.equal(
        lostWorkers.machines.length,
        0,
        "Provider failure must not prevent machine destruction.",
      );
      assert.equal(
        (
          await pool.query("SELECT state FROM lux_jobs WHERE run_id=$1", [
            second.id,
          ])
        ).rows[0]!.state,
        "retiring",
        "Unconfirmed model cancellation must stay pending.",
      );
      await alice.update("run", second.id, { sessionId: undefined });
      await dispatch(lostWorkers, fakeAPI);
      assert.equal(
        (
          await pool.query("SELECT state FROM lux_jobs WHERE run_id=$1", [
            second.id,
          ])
        ).rows[0]!.state,
        "retired",
      );
      await command(alice, second.id, "close");
      assert.equal((await alice.get("run", second.id)).state, "failed");
      const third = await enqueue(alice, agent.id);
      const thirdJob = (
        await pool.query(
          "UPDATE lux_jobs SET state='active',machine_id='process-machine' WHERE run_id=$1 RETURNING *",
          [third.id],
        )
      ).rows[0]!;
      // A failed provider read must keep its cause without provider payloads.
      const failedReadRetrieve = fakeAPI.retrieve.bind(fakeAPI);
      fakeAPI.retrieve = async () => {
        throw new APIConnectionTimeoutError();
      };
      await alice.update("run", third.id, { sessionId: "test-failed-read" });
      await pool.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase) VALUES($1,$2,$3,$4,'explore')",
        ["test-failed-read", third.id, owner, thirdJob.attempt_id],
      );
      try {
        const failedRpc = remoteConnection(
          origin,
          third.id,
          unseal(thirdJob.token_box, third.id),
        );
        await assert.rejects(
          failedRpc("provider", "retrieve", ["test-failed-read"]),
          /provider\.retrieve.*502/,
        );
        assert(
          (await alice.forRun("event", third.id)).some(
            (event) => event.message === "Provider retrieve failed: timeout.",
          ),
        );
        assert.equal(
          (
            await pool.query(
              "SELECT count(*)::int AS count FROM lux_rpc WHERE run_id=$1 AND state='started'",
              [third.id],
            )
          ).rows[0].count,
          0,
          "A failed provider read has no unknown write result.",
        );
      } finally {
        fakeAPI.retrieve = failedReadRetrieve;
        await alice.update("run", third.id, { sessionId: undefined });
        await pool.query("DELETE FROM lux_sessions WHERE session_id=$1", [
          "test-failed-read",
        ]);
      }
      await command(alice, third.id, "stop");
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL("../src/worker.ts", import.meta.url))],
        {
          env: {
            NODE_ENV: "test",
            PATH: process.env.PATH,
            APP_ORIGIN: origin,
            LUX_RUN_ID: third.id,
            LUX_RUN_TOKEN: unseal(thirdJob.token_box, third.id),
            LUX_EXPIRES_AT: String(new Date(thirdJob.expires_at).getTime()),
            LUX_TEST_TRANSPORT: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "";
      child.stdout.on("data", (b) => {
        output += b.toString();
      });
      child.stderr.on("data", (b) => {
        output += b.toString();
      });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 10000);
      const code = await new Promise<number | null>((resolve) =>
        child.on("exit", resolve),
      );
      clearTimeout(timeout);
      assert.equal(code, 0, output);
      assert(!output.includes("private-test-value"));
      assert.equal((await alice.get("run", third.id)).state, "stopped");
      await dispatch(lostWorkers, fakeAPI);

      // An allowance rejection rolls back both ledgers and disables the schedule.
      const settledUsage = await usageLedger(alice);
      const committedUsage =
        settledUsage.usedCents + settledUsage.reservedCents;
      const runHold = (await alice.get("agent", agent.id)).maxCostCents;
      await pool.query(
        "UPDATE lux_limits SET monthly_cents=$2 WHERE owner=$1",
        [owner, committedUsage + runHold - 1],
      );
      await alice.update("agent", agent.id, {
        intervalMinutes: 60,
        lastScheduledRunAt: 1,
        nextRunAt: Date.now() - 1,
        scheduledMonth: "2000-01",
        scheduledRuns: 0,
      });
      const platformBefore = (
        await pool.query(
          "SELECT cents FROM lux_usage WHERE owner='__platform__' AND month=date_trunc('month',now())::date",
        )
      ).rows[0]!.cents;
      await withoutHostedLimits(alice, agent.id, () =>
        enqueueScheduled(alice, agent.id),
      );
      assert.equal((await alice.get("agent", agent.id)).intervalMinutes, 0);
      assert.equal((await alice.get("agent", agent.id)).nextRunAt, undefined);
      assert.match(
        (await alice.get("agent", agent.id)).scheduleDisabledReason!,
        /monthly spending limit/,
      );
      assert.equal(
        (await usageLedger(alice)).reservedCents,
        settledUsage.reservedCents,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT cents FROM lux_usage WHERE owner='__platform__' AND month=date_trunc('month',now())::date",
          )
        ).rows[0]!.cents,
        platformBefore,
      );
      await withoutHostedLimits(alice, agent.id, () =>
        enqueueScheduled(alice, agent.id),
      );
      assert.equal((await alice.list("run")).length, 5);

      // A full final reservation also disables the schedule immediately.
      await pool.query(
        "UPDATE lux_limits SET monthly_cents=$2 WHERE owner=$1",
        [owner, committedUsage + runHold],
      );
      await alice.update("agent", agent.id, {
        intervalMinutes: 60,
        nextRunAt: Date.now() - 1,
        lastScheduledRunAt: 0,
        scheduleWindow: {
          days: [0, 1, 2, 3, 4, 5, 6],
          start: "00:00",
          end: "24:00",
          maxRunsPerMonth: 100,
        },
      });
      await withoutHostedLimits(alice, agent.id, () =>
        Promise.all([
          enqueueScheduled(alice, agent.id),
          enqueueScheduled(new PostgresStore(owner), agent.id),
        ]),
      );
      assert.equal((await alice.list("run")).length, 6);
      assert.equal((await alice.get("agent", agent.id)).intervalMinutes, 0);
      assert.equal((await usageLedger(alice)).remainingCents, 0);
      assert.equal(
        (await usageLedger(alice)).activeWorkers,
        0,
        "Queued jobs are not active workers.",
      );
      const waitForStoppedRun = async (id: string) => {
        const until = Date.now() + 30000;
        do {
          await dispatch(lostWorkers, fakeAPI);
          if ((await runCleanup(alice, id)).cleanupComplete) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        } while (Date.now() < until);
        assert(
          (await runCleanup(alice, id)).cleanupComplete,
          "Stopped test run must retire its worker and close sessions before capacity assertions",
        );
      };
      const lastRun = (await alice.list("run"))[0]!;
      await command(alice, lastRun.id, "stop");
      await waitForStoppedRun(lastRun.id);

      // A previous month's reservations do not reduce the new allowance.
      await pool.query(
        "UPDATE lux_usage SET month=(date_trunc('month',now())-interval '1 month')::date WHERE owner=$1",
        [owner],
      );
      assert.equal(
        (await usageLedger(alice)).remainingCents,
        committedUsage + runHold,
      );
      assert.equal(
        (await alice.get("agent", agent.id)).intervalMinutes,
        0,
        "A new month must not enable a disabled schedule.",
      );
      const waitingRun = await enqueue(alice, agent.id);
      await pool.query(
        "UPDATE lux_limits SET concurrent_runs=1 WHERE owner=$1",
        [owner],
      );
      await alice.update("agent", agent.id, {
        intervalMinutes: 60,
        nextRunAt: Date.now() - 1,
      });
      await withoutHostedLimits(alice, agent.id, () =>
        enqueueScheduled(alice, agent.id),
      );
      assert.equal(
        (await alice.get("agent", agent.id)).intervalMinutes,
        60,
        "A full run slot must delay the schedule, not disable it.",
      );
      assert((await alice.get("agent", agent.id)).nextRunAt! > Date.now());
      await command(alice, waitingRun.id, "stop");
      await waitForStoppedRun(waitingRun.id);
      const oldGlobalLimit = process.env.LUX_MONTHLY_CENTS;
      try {
        process.env.LUX_MONTHLY_CENTS = "1";
        await alice.update("agent", agent.id, {
          nextRunAt: Date.now() - 1,
          lastScheduledRunAt: 1,
        });
        await withoutHostedLimits(alice, agent.id, () =>
          enqueueScheduled(alice, agent.id),
        );
        assert.equal((await alice.get("agent", agent.id)).intervalMinutes, 0);
        assert.match(
          (await alice.get("agent", agent.id)).scheduleDisabledReason!,
          /platform/,
        );
        assert.equal((await usageLedger(alice)).reservedCents, 0);
      } finally {
        if (oldGlobalLimit === undefined) delete process.env.LUX_MONTHLY_CENTS;
        else process.env.LUX_MONTHLY_CENTS = oldGlobalLimit;
      }
      // Sandbox cleanup must not require a browser worker. Keep deletion blocked
      // for active runs, uncertain session creation, and open provider sessions.
      const sandboxProject = await alice.insert(
        "project",
        projectSchema.parse({
          name: "Sandbox cleanup",
          origin: "https://sandbox-cleanup.example.test",
        }),
      );
      const sandboxAgent = await alice.insert(
        "agent",
        agentSchema.parse({
          projectId: sandboxProject.id,
          name: "Sandbox cleanup",
          task: "Read one public page",
          mode: "vanilla",
        }),
      );
      const sandboxRun = await new Runner(alice).startRun(sandboxAgent.id);
      assert.equal(
        (await runCleanup(alice, sandboxRun.id)).cleanupComplete,
        false,
      );
      await alice.update("run", sandboxRun.id, {
        state: "completed",
        sessionCreating: true,
      });
      assert.equal(
        (await runCleanup(alice, sandboxRun.id)).cleanupComplete,
        false,
      );
      await alice.update("run", sandboxRun.id, { sessionCreating: false });
      await alice.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,phase) VALUES($1,$2,$3,'explore')",
        [`sandbox-${sandboxRun.id}`, sandboxRun.id, owner],
      );
      const removeSandboxAgent = () =>
        hostedAPI(
          new Request(`${origin}/api/agents/${sandboxAgent.id}`, {
            method: "DELETE",
            headers: {
              "x-lux-csrf": csrf(owner),
              origin: process.env.APP_ORIGIN!,
            },
          }),
          owner,
        );
      await assert.rejects(removeSandboxAgent, /verify resource cleanup/);
      await alice.query(
        "UPDATE lux_sessions SET closed=true WHERE owner=$1 AND run_id=$2",
        [owner, sandboxRun.id],
      );
      assert.equal(
        (await runCleanup(alice, sandboxRun.id)).cleanupComplete,
        true,
      );
      assert.equal((await removeSandboxAgent()).status, 200);
      await assert.rejects(
        () => alice.get("agent", sandboxAgent.id),
        /not found/,
      );
      assert.equal((await alice.get("run", sandboxRun.id)).state, "completed");

      await t.test(
        "a split tool result reaches the model under email redaction",
        async (t) => {
          const workspace = `workspace:${randomUUID()}`;
          const store = new PostgresStore(workspace, pool);
          await store.query(
            "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Trace fixture',$2)",
            [workspace, owner],
          );
          const project = await store.insert(
            "project",
            projectSchema.parse({ origin: "https://example.test" }),
          );
          const agent = await store.insert(
            "agent",
            agentSchema.parse({ projectId: project.id }),
          );
          const username = "private-fixture-user";
          const password = "tiny-pass";
          await saveLogin(store, project.id, { username, password });
          const queued = await new Runner(store).startRun(agent.id);
          const sessionId = `test-${queued.id}`;
          const run = await store.update("run", queued.id, {
            state: "running",
            sessionId,
          });
          const token = randomUUID();
          await store.query(
            "INSERT INTO lux_jobs(run_id,owner,state,token_hash,token_box,attempt_id,expires_at) VALUES($1,$2,'active',$3,$4,gen_random_uuid(),now()+interval '5 minutes')",
            [run.id, workspace, digest(token), seal(token, run.id)],
          );
          await store.query(
            "INSERT INTO lux_sessions(session_id,run_id,owner,phase) VALUES($1,$2,$3,'explore')",
            [sessionId, run.id, workspace],
          );
          const worker = remoteStore(remoteConnection(origin, run.id, token));
          const api = new FakeAPI("test");
          const delivered: string[] = [];
          api.result = async (_id, action, result) => {
            assert(result.success);
            assert(result.output.includes("reader@example.test"));
            delivered.push(action.call_id);
          };
          const padding = "x".repeat(30000);
          // The worker has no project login. Only the server knows to mask it.
          const link = '<a href="/verify?code=123">go</a>';
          const safeLink = link.replace("123", "[redacted]");
          for (const [label, input, expected] of [
            ["quoted link", link, safeLink],
            ["source", 'const code="a b"', 'const code=[redacted]"a b"'],
            ["login", username, "[redacted]"],
            ["short login", password, "[redacted]"],
            ["bearer", 'Bearer hidden" next', 'Bearer [redacted]" next'],
          ] as const) {
            for (const first of [false, true]) {
              await t.test(
                `${label} in the ${first ? "first" : "later"} piece`,
                async () => {
                  const text = (value: string) =>
                    first ? `${value} ${padding}` : `${padding} ${value}`;
                  const before = objectReads;
                  const step = await saveTrace(
                    worker,
                    run,
                    traceStep(run, randomUUID(), {
                      type: "tool",
                      name: "Tool",
                      status: "completed",
                      timing: "observed",
                    }),
                    { text: text(input) },
                  );
                  assert.equal(objectReads - before, 1);
                  const body = (await store.get("evidence", step.id))
                    .observation.body!;
                  const masked = first && input === password ? "*" : expected;
                  assert.equal(body, JSON.stringify({ text: text(masked) }));
                  assert.equal(step.trace?.payloadHash, digest(body));
                  assert(!JSON.stringify(step).includes(username));
                  assert(!JSON.stringify(step).includes(password));
                  if (label === "login" && !first) {
                    const partId = step.trace.parts?.[0];
                    assert(partId);
                    const receipt = (
                      await store.query(
                        "SELECT request_id, response FROM lux_rpc JOIN lux_records ON request_id=(data#>>'{blob,partReceipt}')::uuid WHERE run_id=$1 AND owner=$2 AND id=$3",
                        [run.id, workspace, partId],
                      )
                    ).rows[0];
                    const journal = JSON.parse(
                      unseal(receipt.response, run.id),
                    );
                    assert(journal.traceMasks);
                    assert(!JSON.stringify(journal).includes(username));
                    const replay = await workerAPI(
                      new Request(`${origin}/api/worker/store`, {
                        method: "POST",
                        headers: {
                          "content-type": "application/json",
                          authorization: `Bearer ${token}`,
                        },
                        body: JSON.stringify({
                          runId: run.id,
                          requestId: receipt.request_id,
                          method: "insert",
                          args: ["evidence", journal.value],
                        }),
                      }),
                      "store",
                    );
                    assert.deepEqual(await replay.json(), {
                      value: journal.value,
                    });
                  }
                },
              );
            }
          }
          await t.test("split messages preserve serialized masks", async () => {
            const roundTrip = async (payload: object) => {
              const expected = JSON.stringify(payload);
              const before = objectReads;
              const step = await saveTrace(
                worker,
                run,
                traceStep(run, randomUUID(), {
                  type: "tool",
                  name: "Tool",
                  status: "completed",
                  timing: "observed",
                }),
                payload,
              );
              const reads = Math.ceil(expected.length / padding.length) - 1;
              assert.equal(objectReads - before, reads);
              assert.equal(step.trace?.payloadHash, digest(expected));
              const saved = await store.get("evidence", step.id);
              assert.equal(saved.observation.body, expected);
            };
            for (const first of [false, true]) {
              const text = (line: string) =>
                first ? `${line} ${padding}` : `${padding} ${line}`;
              await roundTrip({
                arguments: { text: text("token=[redacted]\nnext line") },
              });
              await roundTrip({
                result: {
                  success: false,
                  error: text("exit code=[redacted]\r\nBearer [redacted]\nend"),
                },
              });
            }
            const output = (text: string) => ({
              result: { success: true, output: JSON.stringify({ text }) },
            });
            const marker = "[redacted]";
            const line = ` code=${marker} next`;
            const offset = JSON.stringify(output(line)).indexOf(marker);
            for (const cut of [padding.length, padding.length * 2]) {
              for (let i = 0; i < marker.length; i++) {
                await roundTrip(output("x".repeat(cut - offset - i) + line));
              }
            }
          });
          for (const mode of ["off", "on", "older worker", "policy changed"]) {
            const enabled = mode !== "off";
            // Older images never ask. A current image can also see the old
            // setting immediately before a workspace turns redaction on.
            const client = new Proxy(worker, {
              get(target, key) {
                if (
                  key !== "shouldRedactTraceEmails" ||
                  !enabled ||
                  mode === "on"
                )
                  return Reflect.get(target, key);
                if (mode === "older worker") return () => false;
                return async () => {
                  const previous = await worker.shouldRedactTraceEmails();
                  assert.equal(previous, false);
                  await store.query(
                    "UPDATE lux_workspace_data_controls SET settings=$2 WHERE owner=$1",
                    [workspace, { redactEmails: true }],
                  );
                  return previous;
                };
              },
            });
            const runner = new Runner(client, api);
            runner.tool = async () => ({
              text: `first@example.test ${padding} reader@example.test ${link} ${username}`,
            });
            await store.query(
              "INSERT INTO lux_workspace_data_controls(owner,settings) VALUES($1,$2) ON CONFLICT(owner) DO UPDATE SET settings=EXCLUDED.settings",
              [
                workspace,
                { redactEmails: enabled && mode !== "policy changed" },
              ],
            );
            const before = objectReads;
            const callId = randomUUID();
            await runner.execute(run, {
              type: "function_call",
              turn_id: "turn",
              call_id: callId,
              name: "inspect_run",
              arguments: {},
            });
            assert.equal(delivered.at(-1), callId);
            assert.equal(objectReads - before, 1, mode);
            assert.equal(
              (await worker.call(run.id, `explore:${sessionId}`, callId))
                ?.state,
              "done",
            );
            const step = (await store.forRun("evidence", run.id, false)).find(
              (item) =>
                item.trace?.callId === callId &&
                item.trace.status === "completed",
            );
            assert.equal(step?.trace?.parts?.length, 1);
            const saved = await store.get("evidence", step.id);
            const body = saved.observation.body!;
            assert.equal(
              JSON.parse(body).result.output,
              JSON.stringify({
                text: `${enabled ? "[redacted]" : "first@example.test"} ${padding} ${enabled ? "[redacted]" : "reader@example.test"} ${safeLink} [redacted]`,
              }),
            );
            assert.equal(
              saved.trace?.payloadHash,
              createHash("sha256").update(body).digest("hex"),
            );
            if (mode === "older worker") {
              const { trace, phase, kind, contextId, action } = saved;
              await assert.rejects(
                async () =>
                  worker.insert("evidence", {
                    runId: run.id,
                    phase,
                    kind,
                    contextId,
                    action,
                    observation: {
                      body: body
                        .replace("[redacted]", "first@example.test")
                        .slice(0, 30000),
                    },
                    trace: {
                      ...trace,
                      source: "corrupt",
                      payloadHash: "0".repeat(64),
                    },
                  }),
                /Trace content integrity check failed/,
              );
              // Reading a completed trace must not depend on replay state.
              await store.query("DELETE FROM lux_rpc WHERE run_id=$1", [
                run.id,
              ]);
              assert.equal(
                (await store.get("evidence", step.id)).observation.body,
                body,
              );
            }
          }
          t.diagnostic(
            "Trace cases: serialized masks and worker compatibility passed",
          );
        },
      );
    } finally {
      await runner?.executor.close();
      await target.close();
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => webhookServer.close(() => r()));
      await new Promise<void>((r) => s3.close(() => r()));
    }
  },
);
type RecordsFinding = import("../src/domain.ts").Finding;

async function enqueue(...args: Parameters<typeof nativeEnqueue>) {
  return historicalWorker(args[0], await enqueueHistorical(...args));
}
