// Failure modes: tenant/scope leaks; pending worker/provider cleanup reported as
// confirmed; stale heartbeats during long operations hidden; continuation keeps
// old failure evidence; missing usage shown as free; evidence bodies fetched for
// a summary; API and MCP diagnostics drift.
// Derived cleanup states: not_started -> pending when creation starts; pending
// -> confirmed only when workers are retired, all sessions closed, no uncertain
// creation and all target resources complete. A continuation returns to pending.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { operationalTelemetry, flushTelemetry } from "../src/observability.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { customerRequest } from "../src/customer-requests.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { buildRunDiagnostics } from "../src/run-diagnostics.ts";

test("uncertain session creation and terminal runs cannot claim cleanup", async () => {
  const run = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    state: "blocked",
    phase: "explore",
    snapshot: { agent: { mode: "vanilla" } },
    sessionCreating: true,
  } as any;
  const diagnostic = buildRunDiagnostics({
    run,
    evidence: [],
    resources: [],
    findings: [],
    sessions: [],
    worker: null,
  });
  assert.equal(diagnostic.cleanup.state, "pending");
  assert(
    diagnostic.issues.some(
      (issue) => issue.code === "session_creation_uncertain",
    ),
  );
  assert.equal(
    buildRunDiagnostics({
      run: { ...run, sessionCreating: false, sessionId: "untracked-session" },
      evidence: [],
      resources: [],
      findings: [],
      sessions: [],
      worker: null,
    }).cleanup.state,
    "pending",
  );
});

test(
  "run diagnostics agree across customer API, MCP and saved run detail",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `diagnostics_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
    process.env.APP_ORIGIN = "https://lux.example.test";
    const exported: any[] = [];
    const collector = createServer(async (request, response) => {
      const parts = [];
      for await (const part of request) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts).toString());
      for (const resource of body.resourceSpans)
        for (const scope of resource.scopeSpans) exported.push(...scope.spans);
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    }).listen(0, "127.0.0.1");
    await once(collector, "listening");
    process.env.LUX_OTLP_ENDPOINT = `http://127.0.0.1:${(collector.address() as { port: number }).port}/v1/traces`;
    process.env.LUX_TELEMETRY_SAMPLE_RATE = "1";
    const pool = database();
    const owner = `clerk:diagnostic_${randomUUID()}`;
    const store = new PostgresStore(owner);
    t.mock.method(globalThis, "fetch", async () => {
      throw Error("This check must not contact paid services.");
    });
    try {
      await migrate(pool);
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          mode: "vanilla",
          task: "Check sign-in",
        }),
      );
      let run = await new Runner(store).startRun(agent.id);
      const attempt = randomUUID();
      await store.query(
        "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,state,attempt_id,machine_id,started_at,heartbeat_at,expires_at,error) VALUES($1,$2,'private-token','private-box','active',$3,'worker-1',now()-interval '5 minutes',now()-interval '4 minutes',now()+interval '1 hour','Worker process failed during run-step.')",
        [run.id, owner, attempt],
      );
      await store.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase) VALUES('session-test',$1,$2,$3,'explore')",
        [run.id, owner, attempt],
      );
      run = await store.update("run", run.id, {
        state: "blocked",
        error: "Review saved evidence.",
        sessionId: "session-test",
      });
      const access = {
        owner,
        id: "diagnostic-test",
        scopes: ["read" as const],
      };
      const request = new Request(
        `https://lux.example.test/api/v1/runs/${run.id}/diagnostics`,
      );
      const response = await customerRequest(request, access, (req) =>
        hostedAPI(req, owner, access, store),
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const diagnostic = await response.json();
      assert.equal(diagnostic.traceId, run.id.replaceAll("-", ""));
      assert.equal(diagnostic.cleanup.state, "pending");
      assert.equal(diagnostic.worker.attemptId, attempt);
      assert(
        diagnostic.issues.some(
          (issue: any) => issue.code === "worker_heartbeat_stale",
        ),
      );
      assert(
        diagnostic.issues.some((issue: any) => issue.code === "run_blocked"),
      );
      assert(!JSON.stringify(diagnostic).includes("private-token"));
      assert(!JSON.stringify(diagnostic).includes("private-box"));
      const tool = await callCustomerTool(
        "lux_get_runs_by_id_diagnostics",
        { id: run.id },
        access,
        undefined,
        (req, account, token) => hostedAPI(req, account, token, store),
      );
      assert.equal(tool.isError, false);
      const mcp = JSON.parse(tool.content[0]!.text).result;
      assert.equal(mcp.cleanup.state, diagnostic.cleanup.state);
      assert.deepEqual(
        mcp.issues.map((issue: any) => issue.code),
        diagnostic.issues.map((issue: any) => issue.code),
      );
      await assert.rejects(
        customerRequest(request, { ...access, scopes: ["run"] }, (req) =>
          hostedAPI(req, owner, access, store),
        ),
        /does not permit/,
      );
      try {
        await hostedAPI(request, "clerk:someone-else");
        assert.fail("Cross-account read succeeded");
      } catch (error) {
        assert.equal(failure(error).status, 404);
      }
      const detail = await (
        await hostedAPI(
          new Request(`https://lux.example.test/api/runs/${run.id}`),
          owner,
          undefined,
          store,
        )
      ).json();
      assert.equal(detail.diagnostics.cleanup.state, diagnostic.cleanup.state);
      await store.query(
        "UPDATE lux_jobs SET state='retired',compute_stopped_at=now() WHERE run_id=$1",
        [run.id],
      );
      await store.query("UPDATE lux_sessions SET closed=true WHERE run_id=$1", [
        run.id,
      ]);
      await store.update("run", run.id, { state: "stopped" });
      const retired = await (
        await hostedAPI(request, owner, access, store)
      ).json();
      assert.equal(retired.cleanup.state, "confirmed");
      assert(
        !retired.issues.some(
          (issue: any) => issue.code === "worker_heartbeat_stale",
        ),
      );
      assert(
        retired.timeline.some((entry: any) => entry.stage === "worker_stopped"),
      );
      await flushTelemetry();
      const spans = exported.filter(
        (span) => span.traceId === run.id.replaceAll("-", ""),
      );
      for (const operation of [
        "api.request",
        "db.query",
        "run.state",
        "run.cost",
      ])
        assert(
          spans.some((span) => span.name === operation),
          `Missing ${operation} span`,
        );
      assert(
        spans.some(
          (span) =>
            span.name === "run.cost" &&
            span.attributes.some(
              (attr: any) => attr.key === "lux.cost.estimated_usd_micros",
            ),
        ),
      );
      for (const key of ["lux.cost.status", "lux.cost.missing_sources"])
        assert(
          spans.some(
            (span) =>
              span.name === "run.cost" &&
              span.attributes.some((attr: any) => attr.key === key),
          ),
          `Missing ${key}`,
        );
      assert(!JSON.stringify(exported).includes("private-token"));
      assert(!JSON.stringify(exported).includes("private-box"));
      await mkdir("test-results/observability", { recursive: true });
      await writeFile(
        "test-results/observability/api-otlp.json",
        JSON.stringify({ paidCalls: 0, spans }, null, 2),
      );
      await writeFile(
        "test-results/observability/run-diagnostics.json",
        JSON.stringify(
          {
            passed: true,
            command: "node --test test/run-diagnostics.test.ts",
            paidCalls: 0,
            blocked: diagnostic,
            retired,
          },
          null,
          2,
        ),
      );
    } finally {
      await operationalTelemetry().shutdown();
      await new Promise<void>((resolve) => collector.close(() => resolve()));
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test("standing cost caveats do not mark fully metered usage incomplete", () => {
  const run = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    state: "completed",
    phase: "explore",
    snapshot: { agent: { mode: "vanilla" } },
  } as any;
  const caveats = [
    "Provider bills do not identify individual Lux runs.",
    "Model prices can differ for cache writes and long-context calls.",
  ];
  const cost = (status: string, meteringUnknown: boolean) =>
    ({
      currency: "USD",
      status,
      totalEstimatedMicros: 0,
      budgetMicros: null,
      tokens: { input: 0, cachedInput: 0, output: 0 },
      workerAttempts: [],
      unknown: meteringUnknown
        ? ["Some model usage is unavailable.", ...caveats]
        : caveats,
      meteringUnknown,
    }) as any;
  const issues = (value: any) =>
    buildRunDiagnostics({
      run,
      evidence: [],
      resources: [],
      findings: [],
      sessions: [],
      worker: null,
      cost: value,
    }).issues.map((issue) => issue.code);
  assert(!issues(cost("estimated", false)).includes("cost_unknown"));
  assert(issues(cost("incomplete", true)).includes("cost_unknown"));
  assert(issues(cost("pending", true)).includes("cost_unknown"));
});
