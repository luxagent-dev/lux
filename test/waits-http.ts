import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { performanceDatabase } from "./performance-database.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Agent } from "../src/domain.ts";
import { PostgresStore } from "../src/postgres.ts";
import {
  cancelQueuedStart,
  startManualRun,
  startQueuedRun,
} from "../src/run-admission.ts";
import { digest, seal } from "../src/secrets.ts";
// An agent waits for an approval, a run or a queued start instead of polling.
// Failures this checks:
// 1. A decision, or the end of a run, during a wait is noticed only when the
//    wait times out, or never.
// 2. A decision made before the wait starts is missed.
// 3. A request that expires during a wait keeps its agent waiting.
// 4. An unchanged wait outlasts the route's 60 seconds, so the agent gets an
//    error instead of an answer.
// 5. A paused or blocked run, which can stay so for days, keeps an agent
//    calling.
// 6. A queued start that starts, fails or is canceled looks like the others,
//    or an older run is taken for the new one.
// 7. Waits hold database connections, so other requests stall.
// 8. An agent that hangs up leaves its wait running.
// 9. An agent in a loop opens waits without a limit.
// 10. A wait shows another account's approval, run or agent.
const output = "test-results/waits";
await mkdir(output, { recursive: true });
const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
const clients: Client[] = [];
const checks: Record<string, unknown>[] = [];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  app = await createHostedHTTPFixture();
  const { origin, pool } = app;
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

  const account = async () => {
    const userId = `user_token_other_${randomUUID()}`;
    const owner = `clerk:${userId}`;
    const store = new PostgresStore(owner, pool);
    await store.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [owner, seal("sk-test-browser-openai", `${owner}:openai`)],
    );
    const token = `lux_${randomBytes(32).toString("base64url")}`;
    await pool.query(
      "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,'Waits fixture',$3,$4,now()+interval '1 hour')",
      [randomUUID(), owner, digest(token), ["read", "write", "run"]],
    );
    const client = new Client({ name: "waits-fixture", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    clients.push(client);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const from = performance.now();
      const result = await client.callTool({ name, arguments: args });
      const [content] = result.content as { text?: string }[];
      const parsed = JSON.parse(content?.text || "null");
      return {
        isError: !!result.isError,
        status: parsed.status as number,
        result: parsed.result,
        endedAt: performance.now(),
        ms: Math.round(performance.now() - from),
      };
    };
    return { userId, owner, store, token, call };
  };
  type Account = Awaited<ReturnType<typeof account>>;
  const invite = (from: Account, email: string) =>
    from.call("lux_post_findings_team_invites", {
      body: { email },
      idempotencyKey: randomUUID(),
    });
  const waitForApproval = (from: Account, id: string) =>
    from.call("lux_get_approvals_requests_by_id_wait", { id });
  const waitForRun = (from: Account, id: string) =>
    from.call("lux_get_runs_by_id_wait", { id });
  // Decides on the real approval page's form, as the signed-in owner.
  const decide = async (
    by: Account,
    url: string,
    id: string,
    decision: "approve" | "deny",
  ) => {
    const headers = app!.headers(by.userId);
    const html = await (await fetch(url, { headers })).text();
    const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1];
    assert(csrf, "The approval page has its form");
    const response = await fetch(`${origin}/approve/decision`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ id, csrf, decision, duration: "once" }),
      redirect: "manual",
    });
    assert.equal(response.status, 303, await response.text());
    return performance.now();
  };
  const addAgent = async (store: PostgresStore, name: string) => {
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: `https://${name}.example.test` }),
    );
    return store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        mode: "vanilla",
        maxCostCents: 100,
      }),
    );
  };
  const addRun = async (store: PostgresStore, of: string | Agent) => {
    const agent = typeof of === "string" ? await addAgent(store, of) : of;
    const project = await store.get("project", agent.projectId);
    return store.insert("run", {
      execution: "openai_hosted",
      agentId: agent.id,
      snapshot: { project, agent },
      state: "running",
      phase: "explore",
      verifierSessionIds: [],
      actions: 0,
      deadline: Date.now() + 600000,
      cleanPasses: 0,
      discoveryVersion: 1,
    });
  };

  const ana = await account();
  const outsider = await account();
  const running = await addRun(ana.store, "unchanged");
  // Runs beside the other checks, since it takes the full wait.
  const unchanged = waitForRun(ana, running.id);
  // An earlier failure closes this wait; report that failure, not this one.
  unchanged.catch(() => undefined);

  // Approved during the wait; the agent then finishes without being asked.
  const asked = await invite(ana, "one@example.test");
  assert.equal(asked.status, 403);
  assert.match(asked.result.error, /\/wait until waiting is false/);
  const { id, url } = asked.result.approval;
  const pendingWait = waitForApproval(ana, id);
  pendingWait.catch(() => undefined);
  await pause(3000);
  const approvedAt = await decide(ana, url, id, "approve");
  const approved = await pendingWait;
  const noticedMs = Math.round(approved.endedAt - approvedAt);
  assert.equal(approved.result.state, "approved");
  assert.equal(approved.result.waiting, false);
  assert(noticedMs < 4000, `Noticed after ${noticedMs} ms`);
  const invited = await invite(ana, "one@example.test");
  assert(!invited.isError, JSON.stringify(invited));
  assert.equal(invited.result.email, "one@example.test");
  checks.push({ check: "An approval ends the wait", noticedMs });

  // Decided before the wait starts.
  const second = (await invite(ana, "two@example.test")).result.approval;
  await decide(ana, second.url, second.id, "deny");
  const denied = await waitForApproval(ana, second.id);
  assert.equal(denied.result.state, "denied");
  assert.equal(denied.result.waiting, false);
  assert(denied.ms < 2000);
  checks.push({ check: "An earlier decision answers at once", ms: denied.ms });

  // Expires during the wait.
  const third = (await invite(ana, "three@example.test")).result.approval;
  await pool.query(
    "UPDATE lux_action_approvals SET expires_at=now()+interval '3 seconds' WHERE id=$1",
    [third.id],
  );
  const expired = await waitForApproval(ana, third.id);
  assert.equal(expired.result.state, "expired");
  assert.equal(expired.result.waiting, false);
  assert(expired.ms < 7000);
  checks.push({ check: "An expiry ends the wait", ms: expired.ms });

  // A run that ends, and runs that wait for a person.
  const ending = await addRun(ana.store, "ending");
  const endingWait = waitForRun(ana, ending.id);
  endingWait.catch(() => undefined);
  await pause(1500);
  await ana.store.update("run", ending.id, {
    state: "completed",
    stopReason: "Agent finished task",
    completedAt: new Date().toISOString(),
  });
  const endedAt = performance.now();
  const ended = await endingWait;
  const endNoticedMs = Math.round(ended.endedAt - endedAt);
  assert.equal(ended.result.state, "completed");
  assert.equal(ended.result.stopReason, "Agent finished task");
  assert(endNoticedMs < 7000, `Noticed after ${endNoticedMs} ms`);
  assert(JSON.stringify(ended.result).length < 500, "The answer stays short");
  for (const state of ["paused", "blocked"] as const) {
    const stuck = await addRun(ana.store, state);
    await ana.store.update("run", stuck.id, { state });
    const answer = await waitForRun(ana, stuck.id);
    assert.equal(answer.result.waiting, false);
    assert.match(answer.result.next, /resumes or stops/);
    assert(answer.ms < 2000);
  }
  checks.push({ check: "A run's end stops the wait", endNoticedMs });

  // A queued start that starts, one that fails and one that is canceled.
  const bo = await account();
  await bo.store.query(
    "INSERT INTO lux_limits(owner,concurrent_runs,monthly_cents) VALUES($1,1,100000)",
    [bo.owner],
  );
  const blocking = await addRun(bo.store, "blocking");
  const queue = async (name: string) => {
    const agent = await addAgent(bo.store, name);
    // An older run of the same agent must not count as the new one.
    const older = await addRun(bo.store, agent);
    await bo.store.update("run", older.id, { state: "completed" });
    const start = await startManualRun(bo.store, agent.id);
    assert.equal(start.kind, "queued");
    assert(start.kind === "queued");
    return {
      agent,
      older,
      wait: () =>
        bo.call("lux_get_agents_by_id_queued_start_wait", {
          id: agent.id,
          query: { requestedAt: start.queuedStart.requestedAt },
        }),
    };
  };
  const [starts, fails, cancels] = [
    await queue("starts"),
    await queue("fails"),
    await queue("cancels"),
  ];
  const waits = Promise.all([starts.wait(), fails.wait(), cancels.wait()]);
  waits.catch(() => undefined);
  await pause(1500);
  await cancelQueuedStart(bo.store, cancels.agent.id);
  await bo.store.update("agent", fails.agent.id, { maxCostCents: 200 });
  await startQueuedRun(bo.store, fails.agent.id);
  await bo.store.update("run", blocking.id, { state: "completed" });
  // The server's own scheduler starts it.
  await pool.query(
    "UPDATE lux_run_admissions SET next_attempt_at=now() WHERE owner=$1",
    [bo.owner],
  );
  const cron = await fetch(`${origin}/api/cron`, {
    headers: { authorization: `Bearer ${app.cronSecret}` },
  });
  assert.equal(cron.status, 200);
  const [wasStarted, wasFailed, wasCanceled] = await waits;
  assert.equal(wasStarted.result.state, "started", wasStarted.result.error);
  const newest = (await bo.store.listRuns({ agentId: starts.agent.id }))[0];
  assert.equal(wasStarted.result.runId, newest?.id);
  assert.notEqual(newest?.id, starts.older.id);
  assert.equal(wasFailed.result.state, "failed");
  assert.match(wasFailed.result.error, /settings changed/i);
  assert.equal(wasCanceled.result.state, "canceled");
  assert.equal(wasCanceled.result.runId, undefined);
  for (const answer of [wasStarted, wasFailed, wasCanceled]) {
    assert.equal(answer.result.waiting, false);
    assert(answer.ms < 10000);
  }
  checks.push({ check: "A queued start reports what became of it" });

  // Another account's records do not exist.
  for (const answer of [
    await waitForApproval(outsider, id),
    await waitForRun(outsider, running.id),
    await outsider.call("lux_get_agents_by_id_queued_start_wait", {
      id: starts.agent.id,
      query: { requestedAt: new Date().toISOString() },
    }),
  ]) {
    assert.equal(answer.status, 404, JSON.stringify(answer));
    assert(answer.ms < 2000);
  }
  checks.push({ check: "Other accounts get 404" });

  // More open waits than the server has database connections, then a hang-up.
  const cy = await account();
  const crowded = await addRun(cy.store, "crowded");
  const hangUp = new AbortController();
  const open = Array.from({ length: 25 }, () =>
    fetch(`${origin}/api/v1/runs/${crowded.id}/wait`, {
      headers: { authorization: `Bearer ${cy.token}` },
      signal: hangUp.signal,
    }).then(
      (response) => response.status,
      () => "hung up",
    ),
  );
  await pause(3000);
  const beside = await cy.call("lux_get_account");
  assert(!beside.isError);
  assert(beside.ms < 2000, `Another request took ${beside.ms} ms`);
  hangUp.abort();
  assert(
    (await Promise.all(open)).every((status) => status === "hung up"),
    "Every wait was open",
  );
  // The other account's wait is still open, so count this run's reads only.
  await pause(1000);
  // Each connection shows when its last query began.
  const reads = new Set<string>();
  const until = performance.now() + 11000;
  while (performance.now() < until) {
    const seen = await pool.query(
      `SELECT pid,query_start::text AS at FROM pg_stat_activity
       WHERE datname=current_database() AND query LIKE '%"stopReason"%'
         AND query NOT LIKE '%pg_stat_activity%'
         AND query_start>now()-interval '1 second'`,
    );
    for (const row of seen.rows) reads.add(`${row.pid} ${row.at}`);
    await pause(100);
  }
  // The one wait still open reads every 5 seconds; 25 would read 50 times.
  assert(reads.size <= 4, `${reads.size} reads after the hang-up`);
  checks.push({
    check: "25 waits leave other requests fast and end at hang-up",
    besideMs: beside.ms,
    readsAfterHangUp: reads.size,
  });

  // An agent that ignores waiting:false is stopped.
  const di = await account();
  const finished = await addRun(di.store, "finished");
  await di.store.update("run", finished.id, { state: "completed" });
  const statuses: number[] = [];
  // Counts reset each minute, so stay within one.
  const second60 = new Date().getUTCSeconds();
  if (second60 > 45) await pause((61 - second60) * 1000);
  for (let n = 0; n < 32; n++)
    statuses.push((await waitForRun(di, finished.id)).status);
  assert.deepEqual(statuses.slice(0, 30), Array(30).fill(200));
  assert.deepEqual(statuses.slice(30), [429, 429]);
  assert(!(await di.call("lux_get_account")).isError);
  checks.push({ check: "A person can open 30 waits a minute" });

  // Nothing changed: an answer, not an error, before the route's limit.
  const same = await unchanged;
  assert.equal(same.status, 200, JSON.stringify(same));
  assert.equal(same.result.waiting, true);
  assert.equal(same.result.state, "running");
  assert(same.ms > 35000 && same.ms < 50000, `Answered after ${same.ms} ms`);
  checks.push({ check: "An unchanged wait answers in time", ms: same.ms });

  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify({ passed: true, checks }, null, 2),
  );
  console.log(JSON.stringify(checks, null, 2));
} finally {
  await Promise.all(clients.map((client) => client.close()));
  await app?.close();
  await database.close();
}
