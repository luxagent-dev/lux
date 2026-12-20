import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { Pool } from "pg";
import { PostgresStore } from "../src/postgres.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { seal } from "../src/secrets.ts";
import { CLEANUP_CONFIRM_MS } from "../src/run-cleanup.ts";

let unavailable = true,
  deletes = 0,
  healthyPings = 0;
const calls: { method: string; path: string }[] = [];
const failures: string[] = [];
const transport = createServer((req, res) => {
  const path = new URL(req.url!, "http://fixture").pathname;
  calls.push({ method: req.method!, path });
  if (path === "/heartbeat") {
    healthyPings++;
    return res.writeHead(200).end("OK");
  }
  if (path === "/failure") {
    assert.equal(req.method, "POST");
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      failures.push(body);
      res.writeHead(200).end("OK");
    });
    return;
  }
  res.setHeader("Content-Type", "application/json");
  if (unavailable)
    return res.writeHead(403).end(
      JSON.stringify({
        error: {
          message: "Injected provider outage",
          type: "permission_error",
        },
      }),
    );
  if (/\/(traces|turns|artifacts|items)$/.test(path))
    return res
      .writeHead(200)
      .end(JSON.stringify({ data: [], has_more: false }));
  if (req.method === "DELETE") deletes++;
  return res
    .writeHead(200)
    .end(
      JSON.stringify({ id: "operations-session", status: "idle", usage: null }),
    );
}).listen(0, "127.0.0.1");
await once(transport, "listening");
const transportOrigin = `http://127.0.0.1:${(transport.address() as { port: number }).port}`;
// Hold a dispatcher lock in a disposable parent environment throughout this
// drill. The hosted fixture must own a different database, not just a schema.
async function createAppWithBlockedParent(settings: Record<string, string>) {
  const source = new URL(process.env.LUX_TEST_DATABASE_URL!);
  assert.match(source.pathname, /^\/lux_test_/);
  const admin = new Pool({ connectionString: source.toString() });
  const name = `lux_test_health_${randomUUID().replaceAll("-", "")}`;
  let parent: Pool | undefined, lock: import("pg").PoolClient | undefined;
  const previous = process.env.LUX_TEST_DATABASE_URL;
  const closeParent = async () => {
    if (lock) {
      await lock.query("SELECT pg_advisory_unlock_all()");
      lock.release();
    }
    await parent?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.end();
  };
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    source.pathname = `/${name}`;
    source.searchParams.delete("options");
    parent = new Pool({ connectionString: source.toString() });
    lock = await parent.connect();
    await lock.query(
      "SELECT pg_advisory_lock(hashtextextended('lux-dispatch',0))",
    );
    process.env.LUX_TEST_DATABASE_URL = source.toString();
    const child = await createHostedHTTPFixture(settings);
    return {
      ...child,
      close: async () => {
        try {
          await child.close();
        } finally {
          await closeParent();
        }
      },
    };
  } catch (error) {
    await closeParent();
    throw error;
  } finally {
    process.env.LUX_TEST_DATABASE_URL = previous;
  }
}
const app = await createAppWithBlockedParent({
  LUX_CRON_HEARTBEAT_URL: transportOrigin + "/heartbeat",
  LUX_CRON_FAILURE_URL: transportOrigin + "/failure",
  LUX_TEST_PROVIDER_ORIGIN: transportOrigin,
});
// Pool.end() can resolve before its clients finish their socket shutdown.
// Hold that interval open to prove database cleanup never force-kills a client.
const closingClient = await app.pool.connect();
let connectionEnded = false;
closingClient.once("end", () => {
  connectionEnded = true;
});
closingClient.end = new Proxy(closingClient.end, {
  apply(target, receiver, args) {
    setTimeout(() => Reflect.apply(target, receiver, args), 100);
  },
});
closingClient.release();
const cron = () =>
  fetch(app.origin + "/api/cron", {
    headers: { authorization: `Bearer ${app.cronSecret}` },
  });
const health = async () => {
  const response = await fetch(app.origin + "/api/operator/health", {
    headers: app.headers(),
  });
  assert.equal(response.status, 200);
  return response.json();
};
async function waitFor(check: () => boolean) {
  const until = Date.now() + 3000;
  while (!check() && Date.now() < until)
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert(check());
}
try {
  assert.equal((await fetch(app.origin + "/api/operator/health")).status, 401);
  assert.equal(
    (
      await fetch(app.origin + "/api/operator/health", {
        headers: app.headers("user_regular"),
      })
    ).status,
    403,
  );
  const initial = await health();
  assert.equal(initial.status, "degraded");
  assert.deepEqual(initial.monitoring, {
    heartbeat: "configured",
    failureAlerts: "configured",
    logSearch: "missing",
  });
  assert.equal((await fetch(app.origin + "/api/cron")).status, 401);
  assert.equal(healthyPings, 0);
  assert.equal((await cron()).status, 200);
  await waitFor(() => healthyPings === 1);
  assert.equal((await health()).status, "healthy");
  const owner = new PostgresStore(
    `clerk:user_stalled_${randomUUID()}`,
    app.pool,
  );
  const project = await owner.insert(
    "project",
    projectSchema.parse({ origin: "https://target.example.test" }),
  );
  const agent = await owner.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      mode: "vanilla",
      maxMinutes: 1,
    }),
  );
  const run = await owner.insert("run", {
    execution: "openai_hosted",
    agentId: agent.id,
    snapshot: { project, agent },
    state: "stopping",
    phase: "explore",
    verifierSessionIds: [],
    actions: 0,
    deadline: Date.now() + 60000,
    cleanPasses: 0,
    discoveryVersion: 1,
    sessionId: "operations-session",
    explorerSessionId: "operations-session",
    sessionAttempt: randomUUID(),
    nativeReconciliationFailures: 2,
    // The stub rejects the key, and Lux ends such a stop once it is
    // CLEANUP_CONFIRM_MS old. Stay overdue (5 minutes) but short of that limit.
    stoppingAt: new Date(
      Date.now() - CLEANUP_CONFIRM_MS + 300000,
    ).toISOString(),
  });
  await owner.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [owner.owner, seal("sk-test-operations", `${owner.owner}:openai`)],
  );
  await owner.query(
    "INSERT INTO lux_sessions(session_id,run_id,owner) VALUES('operations-session',$1,$2)",
    [run.id, owner.owner],
  );
  const result = await cron();
  assert.equal(
    result.status,
    200,
    "Cron HTTP success is distinct from per-run progress",
  );
  assert.equal((await result.json()).health, "degraded");
  const stalled = await health();
  assert.equal(stalled.status, "degraded");
  assert(
    stalled.backlogs.find(
      (stage: { stage: string }) => stage.stage === "stop_cleanup",
    ).overdue > 0,
  );
  assert.equal(
    (await owner.get("run", run.id)).nativeReconciliationFailures,
    3,
  );
  assert.equal(
    healthyPings,
    1,
    "A stalled run must not send a healthy heartbeat",
  );
  await waitFor(() => failures.length === 1);
  assert(Buffer.byteLength(failures[0]!) <= 8192);
  assert(!failures[0]!.includes("sk-test-operations"));
  assert(!failures[0]!.includes("Injected provider outage"));
  const signal = JSON.parse(failures[0]!);
  assert.equal(signal.status, "degraded");
  assert(
    signal.backlogs.some(
      (stage: { stage: string; overdue: number }) =>
        stage.stage === "stop_cleanup" && stage.overdue > 0,
    ),
  );
  unavailable = false;
  assert.equal((await cron()).status, 200);
  await waitFor(() => healthyPings === 2);
  assert.equal((await owner.get("run", run.id)).state, "stopped");
  assert.equal(deletes, 1);
  assert.equal((await health()).status, "healthy");
  assert.equal(
    (await owner.get("run", run.id)).nativeReconciliationFailures,
    0,
  );
  assert(
    calls.every((call) => call.method !== "POST" || call.path === "/failure"),
    "Recovery must not create a second session",
  );
  await mkdir("test-results/queue/readiness/f08-progress", { recursive: true });
  await writeFile(
    "test-results/queue/readiness/f08-progress/http.json",
    JSON.stringify(
      {
        passed: true,
        runId: run.id,
        stalled,
        providerDeletes: deletes,
        healthyPings,
        failureSignals: failures.length,
        sessionReused: true,
        parentDispatcherLocked: true,
        scope:
          "Production Next HTTP, Clerk JWT and cron authentication, PostgreSQL, local private evidence and synthetic provider HTTP",
      },
      null,
      2,
    ),
  );
} finally {
  await app.close();
  assert(
    connectionEnded,
    "Database cleanup must wait for graceful client shutdown",
  );
  transport.closeAllConnections();
  await new Promise<void>((resolve) => transport.close(() => resolve()));
}
