// A hosted run closes soon after its agent finishes, without a second cron.
// Failures this drill checks:
// 1. A run whose agent finishes between ticks waits for the next tick.
// 2. Waiting costs more than one small status request per run per interval:
//    it queries the database or rereads the session's history.
// 3. A failed status request ends the watch, or is taken as a finished agent.
// 4. A finished run is closed twice, or keeps being polled.
// 5. A session that stays idle without a report is checked again and again.
// 6. A paused run, which can wait for hours, is polled.
// 7. The watch keeps the function open when no run is active.
// 8. An agent that finishes late in the minute waits for the next tick.
// 9. A start waiting for the slot a finished run frees waits for the next tick,
//    or for the 15 seconds between capacity attempts.
// 10. One freed slot starts two waiting runs, or cuts short the longer delay of
//    a start that failed.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { seal } from "../src/secrets.ts";
import { startManualRun } from "../src/run-admission.ts";

const usage = {
  input_tokens: 100,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 50,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 150,
};
const calls: { at: number; method: string; path: string }[] = [];
const finishedAt: Record<string, number> = {};
let failNext = false;
const provider = createServer((req, res) => {
  const path = new URL(req.url!, "http://provider").pathname;
  calls.push({ at: Date.now(), method: req.method!, path });
  const send = (body: unknown, status = 200) =>
    res
      .writeHead(status, { "content-type": "application/json" })
      .end(JSON.stringify(body));
  const session = path.match(/\/sessions\/([a-z-]+)/)?.[1];
  const endedAt = finishedAt[session || ""] ?? Infinity;
  const finished = Date.now() >= endedAt;
  if (failNext && path.endsWith("/finishing")) {
    failNext = false;
    return send({ error: { message: "Injected outage" } }, 503);
  }
  if (path.endsWith("/turns"))
    return send({
      data: finished
        ? [
            {
              id: "turn-done",
              status: "completed",
              usage,
              created_at: Math.floor(endedAt / 1000) - 5,
              completed_at: Math.floor(endedAt / 1000),
            },
          ]
        : [],
      has_more: false,
    });
  if (path.endsWith("/items"))
    return send({
      data: finished
        ? [
            {
              id: "answer",
              type: "message",
              role: "assistant",
              phase: "final_answer",
              status: "completed",
              turn_id: "turn-done",
              content: [
                {
                  type: "output_text",
                  text: '{"findings":[],"blockers":[]}',
                },
              ],
            },
          ]
        : [],
      has_more: false,
    });
  if (/\/(traces|artifacts)$/.test(path))
    return send({ data: [], has_more: false });
  return send({
    id: session,
    created_at: Math.floor(Date.now() / 1000) - 60,
    status: finished || session === "silent" ? "idle" : "running",
    usage,
  });
}).listen(0, "127.0.0.1");
await once(provider, "listening");
const objects = new Map<string, Buffer>();
const storage = createServer(async (req, res) => {
  const key = new URL(req.url!, "http://s3").pathname;
  if (req.method === "PUT") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    objects.set(key, Buffer.concat(chunks));
    return res.writeHead(200, { etag: '"fixture"' }).end();
  }
  const saved = objects.get(key);
  if (req.method === "GET" && saved)
    return res
      .writeHead(200, {
        "content-type": "application/json",
        "content-length": saved.length,
      })
      .end(saved);
  res
    .writeHead(req.method === "DELETE" ? 204 : 404, {
      "content-type": "application/xml",
    })
    .end(
      req.method === "DELETE"
        ? undefined
        : "<Error><Code>NoSuchKey</Code></Error>",
    );
}).listen(0, "127.0.0.1");
await once(storage, "listening");
const app = await createHostedHTTPFixture({
  S3_BUCKET: "lux-closing",
  AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(storage.address() as { port: number }).port}`,
  AWS_ACCESS_KEY_ID: "fixture",
  AWS_SECRET_ACCESS_KEY: "fixture",
  AWS_EC2_METADATA_DISABLED: "true",
  LUX_TEST_PROVIDER_ORIGIN: `http://127.0.0.1:${(provider.address() as { port: number }).port}`,
});
const database = (await app.pool.query("SELECT current_database() AS name"))
  .rows[0].name as string;
const admin = new Pool({
  connectionString: process.env.LUX_TEST_DATABASE_URL,
  max: 1,
});
// This process queues starts itself, so it needs the settings a server has.
for (const name of [
  "DATABASE_URL",
  "LUX_CSRF_SECRET",
  "CRON_SECRET",
  "S3_BUCKET",
  "AWS_REGION",
  "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "CLERK_SECRET_KEY",
  "CLERK_WEBHOOK_SIGNING_SECRET",
])
  process.env[name] ||= "fixture";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const cron = async () =>
  assert.equal(
    (
      await fetch(app.origin + "/api/cron", {
        headers: { authorization: `Bearer ${app.cronSecret}` },
      })
    ).status,
    200,
  );
async function start(
  sessionId: string,
  state: "running" | "paused" = "running",
) {
  const owner = `clerk:user_closing_${randomUUID()}`;
  const store = new PostgresStore(owner, app.pool);
  await store.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [owner, seal("sk-test-operations", `${owner}:openai`)],
  );
  const project = await store.insert(
    "project",
    projectSchema.parse({ origin: `https://${sessionId}.example.test` }),
  );
  const agent = await store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
  );
  const attempt = randomUUID();
  const run = await store.insert("run", {
    execution: "openai_hosted",
    agentId: agent.id,
    snapshot: { project, agent },
    state,
    phase: "explore",
    verifierSessionIds: [],
    actions: 0,
    deadline: Date.now() + 600000,
    cleanPasses: 0,
    discoveryVersion: 1,
    agentReportVersion: 2,
    vanillaStartedAt: new Date().toISOString(),
    sessionId,
    explorerSessionId: sessionId,
    sessionAttempt: attempt,
  });
  await store.query(
    "INSERT INTO lux_sessions(owner,run_id,session_id,phase,attempt_id) VALUES($1,$2,$3,'explore',$4)",
    [owner, run.id, sessionId, attempt],
  );
  return { store, id: run.id };
}
// Starts that wait because the workspace's only slot is taken.
async function queueBehind(test: Awaited<ReturnType<typeof start>>) {
  await test.store.query(
    "INSERT INTO lux_limits(owner,concurrent_runs,monthly_cents) VALUES($1,1,10000) ON CONFLICT(owner) DO UPDATE SET concurrent_runs=1",
    [test.store.owner],
  );
  const agents = [];
  for (const name of ["first", "second"]) {
    const project = await test.store.insert(
      "project",
      projectSchema.parse({ origin: `https://${name}.example.test` }),
    );
    const agent = await test.store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        mode: "vanilla",
        maxCostCents: 100,
      }),
    );
    const queued = await startManualRun(test.store, agent.id);
    assert.equal(queued.kind, "queued");
    agents.push(agent.id);
  }
  return agents;
}
const statusCalls = (session: string, from: number, to = Infinity) =>
  calls.filter(
    (call) =>
      call.at >= from && call.at < to && call.path.endsWith(`/${session}`),
  );
try {
  const finishing = await start("finishing");
  const late = await start("late");
  await start("silent");
  await start("paused", "paused");
  const waiting = await queueBehind(finishing);
  const failing = await queueBehind(late);
  const checked = Date.now();
  await cron();
  const answered = Date.now();
  // The silent run's one full check comes five seconds in. Let it and the
  // heartbeat settle, so any later query comes from waiting.
  await wait(7500);
  const quiet = new Date();
  const beforePoll = calls.length;
  failNext = true;
  await wait(8500);
  const polls = calls.slice(beforePoll);
  const queries = (
    await admin.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1 AND query_start>$2",
      [database, quiet],
    )
  ).rows[0].n as number;
  const working = polls.filter((call) => call.path.includes("/finishing"));
  assert(working.length >= 1, "A working agent is polled between ticks.");
  assert(working.length <= 3, "Polling is bounded by its interval.");
  assert(
    working.every(
      (call) => call.method === "GET" && call.path.endsWith("/finishing"),
    ),
    "Waiting reads only the session's status.",
  );
  assert.equal(failNext, false, "The outage was delivered.");
  assert.equal(
    (await finishing.store.get("run", finishing.id)).state,
    "running",
    "A failed status request does not end the run.",
  );

  // Time from the agent's answer until its run is closed.
  const closesAfter = async (test: typeof finishing, session: string) => {
    const from = (finishedAt[session] = Date.now());
    let run = await test.store.get("run", test.id);
    while (run.state !== "completed" && Date.now() - from < 15000) {
      await wait(200);
      run = await test.store.get("run", test.id);
    }
    const ms = Date.now() - from;
    assert.equal(run.state, "completed", run.error || `${session} still runs`);
    assert(ms < 10000);
    return ms;
  };
  // Both were just tried, as a tick shortly before the run closes would do.
  await app.pool.query(
    "UPDATE lux_run_admissions SET last_attempt_at=now(),next_attempt_at=now()+interval '15 seconds'",
  );
  await app.pool.query(
    `UPDATE lux_run_admissions SET reason='{"kind":"retry"}',next_attempt_at=now()+interval '5 minutes' WHERE owner=$1`,
    [late.store.owner],
  );
  const startedRuns = async (test: typeof finishing, agents: string[]) =>
    (await test.store.list("run")).filter((run) =>
      agents.includes(run.agentId),
    );
  const closedAfterMs = await closesAfter(finishing, "finishing");
  const closed = Date.now();
  while (
    !(await startedRuns(finishing, waiting)).length &&
    Date.now() - closed < 5000
  )
    await wait(100);
  const waitingStartedAfterMs = Date.now() - closed;
  assert.deepEqual(
    (await startedRuns(finishing, waiting)).map((run) => run.agentId),
    [waiting[0]],
    "The longest-waiting start takes the freed slot.",
  );
  await wait(6000);
  assert.equal(statusCalls("finishing", closed).length, 0);
  assert.equal(
    calls.filter(
      (call) => call.method === "DELETE" && call.path.endsWith("/finishing"),
    ).length,
    1,
  );
  assert.equal(statusCalls("paused", answered).length, 0);
  // One status poll, then one full check. The next tick owns it after that.
  assert(statusCalls("silent", answered).length <= 2);
  assert.equal(queries, 0, "Waiting must not query the database.");

  // The next tick would come 60 seconds after this one.
  await wait(checked + 47000 - Date.now());
  const lateClosedAfterMs = await closesAfter(late, "late");
  await wait(3000);
  assert.equal(
    (await startedRuns(late, failing)).length,
    0,
    "A start that failed keeps its delay.",
  );

  await mkdir("test-results/run-closing", { recursive: true });
  await writeFile(
    "test-results/run-closing/receipt.json",
    JSON.stringify(
      {
        passed: true,
        command: "node test/run-closing-http.ts",
        cronCalls: 1,
        cronResponseMs: answered - checked,
        secondsWaited: 8.5,
        statusRequestsWhileWaiting: working.length,
        databaseQueriesWhileWaiting: queries,
        closedAfterMs,
        waitingStartedAfterMs,
        finishedLateInTheMinuteAtSecond: 47,
        lateClosedAfterMs,
      },
      null,
      2,
    ),
  );
  console.log(
    `Runs closed ${closedAfterMs} and ${lateClosedAfterMs} ms after their agents finished. A waiting start took the slot ${waitingStartedAfterMs} ms later.`,
  );
} finally {
  await app.close();
  await admin.end();
  for (const server of [provider, storage]) {
    server.closeAllConnections();
    server.close();
  }
}
