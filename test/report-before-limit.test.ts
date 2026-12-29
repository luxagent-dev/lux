import {
  recordReservation,
  reserveMonthlyAllowance,
} from "../src/account-allowances.ts";
import { lockHostedAdmission } from "../src/hosted-capacity.ts";
// Real PostgreSQL and the real Anthropic adapter; only Anthropic is synthetic.
// The fake session follows the documented budget rules: it rejects messages at
// its cap, resumes paused work shortly after the cap rises, ignores an interrupt
// until then, and lets the request that crosses the cap finish.
//
// Failures: a run that reaches its spending or time limit loses bugs it already
// found; a finished report is dropped because the same request used up the
// budget; asking for the report spends past the run's limit; a lost response or
// a second check asks twice; the interrupt arrives before the paused agent wakes,
// so it keeps testing and spends the money held for the report; one large step
// uses up that money, so the report is lost under the run's limit; the short idle
// gap after an interrupt ends the run; a session that cannot be asked, or that
// ignores the request, stops being resumable; a saved check is told to write a
// bug report. Between scheduler ticks: a finished report waits for the next tick
// because asking for it used up the run's one check; a report finished between two
// looks is missed; Lux asks twice; a run that pauses keeps being polled. While a
// run closes: every step reads the ended session's whole history again; a shared
// read hides an event that arrived later, survives a failed read, carries over to
// the next check, or keeps a history that does not show the end yet. A hunt that
// stops early: it ends with money, time and untested areas left; it is sent back
// after finding a bug, when nothing is left, when it is blocked, or without the
// money to test; it is sent back forever; the moment before it restarts ends the
// run; a lost response loses the request; a refusal loses the report; its first
// empty report is saved at the limit in place of its later work; files that it
// saved before it was sent back are lost. One small area the agent could not
// test: the whole run is marked blocked; the hunt ends early with money left; the
// gap is not shown; a run that could not sign in is marked finished, even if the
// agent says that it was not stopped; a session
// that started before Lux asked the question loses its report. A run that is
// stopped: a report finished since the last check is lost, whatever stopped the
// run; the saved report hides why the run stopped; text that was cut off, or a
// message that is no report, is saved as a result; a report that breaks the
// format says nothing or keeps the session open; a retried cleanup saves a bug
// twice or loses it; a stopped fix check writes bug reports.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Run } from "../src/domain.ts";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";
import { reconcileVanillaRun, watchRunningRuns } from "../src/vanilla.ts";
import { seal } from "../src/secrets.ts";
import { changeRunBudget } from "../src/run-budget.ts";
import { command } from "../src/hosted-runs.ts";
import { useAfterResponse } from "../src/after-response.ts";

type Event = { id: string; type: string; [key: string]: unknown };

// Cents of claude-sonnet-5-5 input, so Lux's estimate matches the session's.
const tokens = (cents: number) => cents * 5000;

class FakeSession {
  id = `sesn_${randomUUID()}`;
  status = "running";
  spent = 10;
  events: Event[] = [];
  budgets: number[] = [];
  requests: string[] = [];
  statusReads = 0;
  historyReads = 0;
  failHistoryRead = 0;
  hideEndFromRead = 0;
  onRequest?: () => void;
  loseNext = false;
  rejectMessages = false;
  failNextMessage = false;
  wakeAfterReads = 0;
  missedInterrupts = 0;
  // The message the agent was finishing when the interrupt arrived.
  lastMessage?: string;
  budget: number;
  constructor(budget: number) {
    this.budget = budget;
    this.add("user.message", { content: [{ type: "text", text: "Test" }] });
  }
  add(type: string, fields: Record<string, unknown> = {}) {
    this.events.push({
      id: `evt_${this.events.length}`,
      type,
      // Whole seconds apart, so each turn has its own start time.
      processed_at: new Date(
        Date.now() - 600000 + this.events.length * 1000,
      ).toISOString(),
      ...fields,
    });
  }
  idle(reason: string) {
    this.status = "idle";
    this.add("session.status_idle", { stop_reason: { type: reason } });
  }
  wake() {
    if (!this.wakeAfterReads) return;
    this.wakeAfterReads = 0;
    this.add("session.status_running");
  }
  work(cents: number, text?: string) {
    this.wake();
    this.spent += cents;
    if (text) this.add("agent.message", { content: [{ type: "text", text }] });
    if (this.spent >= this.budget) this.idle("budget_reached");
    else if (text) this.idle("end_turn");
  }
  view() {
    return {
      id: this.id,
      agent: {
        id: "agent_report",
        model: { id: "claude-sonnet-5-5" },
        system: null,
      },
      environment_id: "env_report",
      status: this.status,
      created_at: new Date().toISOString(),
      updated_at: new Date(1e12 + this.events.length).toISOString(),
      metadata: {},
      usage: {
        input_tokens: tokens(this.spent),
        output_tokens: 0,
        active_seconds: 1,
      },
      budget: {
        type: "limit",
        max_list_cost: { amount: String(this.budget), currency: "USD" },
      },
    };
  }
  async handle(request: Request) {
    const path = new URL(request.url).pathname;
    const refuse = (message: string) =>
      Response.json(
        { type: "error", error: { type: "invalid_request_error", message } },
        { status: 400 },
      );
    if (request.method === "GET" && path.endsWith("/events")) {
      if (this.wakeAfterReads === 1) this.wake();
      else if (this.wakeAfterReads) this.wakeAfterReads--;
      const query = new URL(request.url).searchParams;
      const types = query.getAll("types[]");
      const data = this.events.filter(
        (event) => !types.length || types.includes(event.type),
      );
      if (query.get("order") === "desc") data.reverse();
      if (!types.length && ++this.historyReads === this.failHistoryRead)
        return Response.json(
          { type: "error", error: { type: "api_error", message: "Lost" } },
          { status: 500 },
        );
      if (!types.length && this.historyReads === this.hideEndFromRead)
        data.splice(-2);
      const from = Number(query.get("page") || 0);
      const to = from + Number(query.get("limit") || 100);
      return Response.json({
        data: data.slice(from, to),
        next_page: to < data.length ? String(to) : null,
      });
    }
    if (request.method === "GET") {
      this.statusReads++;
      return Response.json(this.view());
    }
    if (request.method === "DELETE")
      return Response.json({ id: this.id, type: "session_deleted" });
    if (path.endsWith("/archive")) return Response.json(this.view());
    const body = await request.json();
    if (path.endsWith("/events")) {
      const message = body.events.find(
        (event: Event) => event.type === "user.message",
      );
      if (message && this.failNextMessage) {
        this.failNextMessage = false;
        return Response.json(
          { type: "error", error: { type: "api_error", message: "Lost" } },
          { status: 500 },
        );
      }
      if (message && (this.rejectMessages || this.spent >= this.budget))
        return refuse("The session is at its budget.");
      if (this.wakeAfterReads) {
        this.missedInterrupts++;
        return Response.json({ data: [], has_more: false });
      }
      if (body.events.some((event: Event) => event.type === "user.interrupt")) {
        if (this.lastMessage)
          this.add("agent.message", {
            content: [{ type: "text", text: this.lastMessage }],
          });
        this.add("user.interrupt");
        this.idle("end_turn");
      }
      if (message) {
        this.requests.push(message.content[0].text);
        this.add("user.message", { content: message.content });
        this.status = "running";
        this.onRequest?.();
      }
      return Response.json({ data: [], has_more: false });
    }
    const amount = Number(body.budget.max_list_cost.amount);
    if (amount <= this.spent)
      return refuse(
        "budget.max_list_cost must be greater than the session's consumed list cost",
      );
    this.budgets.push(amount);
    this.budget = amount;
    if (this.status === "idle") this.wakeAfterReads = 2;
    this.status = "running";
    if (this.loseNext) {
      this.loseNext = false;
      return Response.json(
        { type: "error", error: { type: "api_error", message: "Lost" } },
        { status: 500 },
      );
    }
    return Response.json(this.view());
  }
}

test(
  "a run reports the bugs it found before its spending or time limit",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const schema = `report_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url.href });
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.href;
    process.env.LUX_CSRF_SECRET = "synthetic-report-limit-secret";
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = new Pool({ connectionString: url.href });
    const store = new PostgresStore(`report:${randomUUID()}`, pool);
    const sessions = new Map<string, FakeSession>();
    const realFetch = globalThis.fetch;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const address = new URL(request.url);
        if (address.hostname !== "api.anthropic.com")
          return realFetch(input, init);
        const session = sessions.get(address.pathname.split("/")[3]!);
        if (session) return session.handle(request);
        if (address.pathname === "/v1/files") {
          const id = address.searchParams.get("scope_id")!;
          return Response.json({
            data: [
              {
                id: `file_${id}`,
                type: "file",
                filename: "files/notes.txt",
                mime_type: "text/plain",
                size_bytes: 5,
                downloadable: true,
                // Saved while testing, before Lux asked for the report.
                created_at: sessions.get(id)!.events[0]!.processed_at,
              },
            ],
            has_more: false,
          });
        }
        if (address.pathname.endsWith("/content")) {
          onDownload?.();
          downloads.push(address.pathname.split("/")[3]!);
          return new Response("notes");
        }
        return Response.json({ data: [], has_more: false });
      },
    );
    const receipts: unknown[] = [];
    const closing: unknown[] = [];
    const downloads: string[] = [];
    let onDownload: (() => void) | undefined;
    const objects = new Map<string, Buffer>();
    const storage = createServer(async (req, res) => {
      const path = new URL(req.url!, "http://fixture").pathname;
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        objects.set(path, Buffer.concat(chunks));
        return res.writeHead(200, { ETag: '"fixture"' }).end();
      }
      const body = objects.get(path);
      if (!body) return res.writeHead(404).end();
      return res.writeHead(200, { "content-length": body.length }).end(body);
    });
    await new Promise<void>((done) => storage.listen(0, "127.0.0.1", done));
    Object.assign(process.env, {
      AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(storage.address() as { port: number }).port}`,
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "local-fixture",
      AWS_SECRET_ACCESS_KEY: "local-fixture",
      S3_BUCKET: "lux-test",
    });

    try {
      await migrate(pool);
      // The test checks each run itself.
      useAfterResponse(() => {});
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          mode: "vanilla",
          model: "claude-sonnet-5-5",
          maxCostCents: 45,
          maxMinutes: 15,
        }),
      );
      // A 45-cent run gets a 40-cent session, and 6 of those cents are held
      // back for the report.
      const start = async (budget = 34, changes: Partial<Run> = {}) => {
        const session = new FakeSession(budget);
        sessions.set(session.id, session);
        const run = await store.insert("run", {
          agentId: agent.id,
          snapshot: { project, agent },
          model: "claude-sonnet-5-5",
          execution: "openai_hosted",
          state: "running",
          phase: "explore",
          actions: 8,
          verifierSessionIds: [],
          deadline: Date.now() + 14 * 60000,
          cleanPasses: 0,
          discoveryVersion: 1,
          agentReportVersion: 2,
          sessionId: session.id,
          explorerSessionId: session.id,
          sessionAttempt: randomUUID(),
          ...changes,
        });
        await store.transaction(async () => {
          await lockHostedAdmission(store);
          await reserveMonthlyAllowance(store, agent.maxCostCents, 10000);
          await recordReservation(
            store,
            run.id,
            run.sessionAttempt!,
            25,
            agent.maxCostCents,
            "hosted",
          );
        });
        await store.query(
          "INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase) VALUES($1,$2,$3,$4,'explore')",
          [session.id, run.id, store.owner, run.sessionAttempt],
        );
        const evidence = await store.insert("evidence", {
          runId: run.id,
          phase: "explore",
          kind: "browser",
          contextId: "browser",
          action: { action: "observe" },
          observation: { url: "https://example.test/", body: "two q2 states" },
        });
        const report = JSON.stringify({
          findings: [
            {
              title: `Two states share one name ${run.id}`,
              severity: "medium",
              surface: null,
              primaryEvidenceId: evidence.id,
              expected: "Each new state gets its own name.",
              actual: "Two states are named q2.",
              impact: "Transitions attach to the wrong state.",
              suggestedFix: "Use a counter that never repeats.",
              steps: "Delete q1.\nAdd a state.",
              evidence: "The canvas shows q2 twice.",
              evidenceIds: [evidence.id],
              duplicateOf: null,
            },
          ],
          blockers: [],
          coverage: { tested: ["Editing states"], notTested: ["Phone size"] },
        });
        const nothing = (
          notTested = ["Phone size"],
          blockers: string[] = [],
          blockersStoppedTesting?: boolean,
          tested = ["Editing states"],
        ) =>
          JSON.stringify({
            findings: [],
            blockers,
            blockersStoppedTesting,
            coverage: { tested, notTested },
          });
        const api = new AnthropicAgentsAPI("synthetic-report-key");
        return {
          session,
          report,
          nothing,
          check: async () => {
            await reconcileVanillaRun(store, run.id, api);
            return store.get("run", run.id);
          },
          run: () => store.get("run", run.id),
          bugs: () => store.forRun("finding", run.id),
        };
      };
      const record = async (
        name: string,
        test: Awaited<ReturnType<typeof start>>,
      ) => {
        const run = await test.run();
        receipts.push({
          name,
          state: run.state,
          stopReason: run.stopReason,
          bugs: (await test.bugs()).length,
          spentCents: test.session.spent,
          capsSet: test.session.budgets,
          timesAsked: test.session.requests.length,
        });
      };

      await t.test("the spending limit", async () => {
        const run = await start();
        run.session.work(24);
        let current = await run.check();
        assert.equal(current.state, "running");
        assert.deepEqual(run.session.budgets, [40]);
        assert.equal(run.session.requests.length, 1);
        assert.match(run.session.requests[0]!, /final report/i);
        assert.equal(run.session.missedInterrupts, 0);
        await run.check();
        assert.equal(run.session.requests.length, 1, "Lux asks once");
        // The report itself uses up the budget.
        run.session.work(6, run.report);
        current = await run.check();
        assert.equal(current.stopReason, "Reported at the spending limit");
        assert.equal(current.error, undefined);
        assert.equal((await run.bugs()).length, 1);
        assert(
          downloads.includes(`file_${run.session.id}`),
          "Files saved before the report request are kept",
        );
        assert(Math.max(...run.session.budgets) <= 40);
        assert.deepEqual(current.coverage, {
          tested: ["Editing states"],
          notTested: ["Phone size"],
        });
        assert.match(current.vanillaResult!, /Not tested: Phone size/);
        await record("spending limit", run);
      });

      await t.test(
        "a finished report at the cap needs no request",
        async () => {
          const run = await start();
          run.session.work(24, run.report);
          await run.check();
          assert.equal((await run.bugs()).length, 1);
          assert.deepEqual(run.session.budgets, []);
          assert.equal(run.session.requests.length, 0);
          await record("finished at the cap", run);
        },
      );

      await t.test("one large step uses up the held money", async () => {
        const run = await start();
        run.session.work(32);
        await run.check();
        // 42 cents spent: past the 40-cent session, under the 45-cent limit.
        assert.deepEqual(run.session.budgets, [45]);
        assert.equal(run.session.requests.length, 1);
        run.session.work(2, run.report);
        const current = await run.check();
        assert.equal(current.stopReason, "Reported at the spending limit");
        assert.equal((await run.bugs()).length, 1);
        await record("one large step", run);
      });

      await t.test("a step that passes the run's limit", async () => {
        const run = await start();
        run.session.work(40);
        await run.check();
        assert.equal(run.session.requests.length, 0);
        assert.deepEqual(run.session.budgets, []);
        assert.equal((await run.check()).state, "paused");
        await record("past the run's limit", run);
      });

      await t.test("a finished report above Lux's own estimate", async () => {
        const run = await start(60);
        run.session.work(37, run.report);
        await run.check();
        assert.equal((await run.bugs()).length, 1);
        await record("finished above the estimate", run);
      });

      await t.test("the time limit", async () => {
        const run = await start(34, { deadline: Date.now() + 10 * 60000 });
        await run.check();
        assert.equal(run.session.requests.length, 0, "Testing has time left");
        const soon = await start(34, { deadline: Date.now() + 2 * 60000 });
        await soon.check();
        assert.equal(soon.session.requests.length, 1);
        assert.deepEqual(soon.session.budgets, [40]);
        await soon.check();
        assert.equal(soon.session.requests.length, 1, "Lux asks once");
        soon.session.work(4, soon.report);
        const current = await soon.check();
        assert.equal(current.stopReason, "Reported at the time limit");
        assert.equal((await soon.bugs()).length, 1);
        await record("time limit", soon);
      });

      await t.test("a lost response is retried and asks once", async () => {
        const run = await start();
        run.session.work(24);
        run.session.loseNext = true;
        await assert.rejects(() => run.check());
        assert.equal(run.session.requests.length, 0);
        await run.check();
        assert.deepEqual(run.session.budgets, [40]);
        assert.equal(run.session.requests.length, 1);
        run.session.work(3, run.report);
        await run.check();
        assert.equal((await run.bugs()).length, 1);
        await record("lost response", run);
      });

      await t.test("the idle gap after the interrupt", async () => {
        const run = await start();
        run.session.work(24);
        await run.check();
        // The interrupt has applied, but the next turn has not started.
        const message = run.session.events.pop()!;
        run.session.status = "idle";
        assert.equal((await run.check()).state, "running");
        run.session.events.push(message);
        run.session.status = "running";
        run.session.work(3, run.report);
        await run.check();
        assert.equal((await run.bugs()).length, 1);
        await record("idle gap", run);
      });

      await t.test("a refused request leaves a resumable pause", async () => {
        const run = await start();
        run.session.work(24);
        run.session.rejectMessages = true;
        await run.check();
        run.session.work(10);
        const current = await run.check();
        assert.equal(current.state, "paused");
        assert.equal(current.stopReason, "Budget reached");
        await record("refused request", run);
      });

      await t.test(
        "an ignored request pauses, and more budget works",
        async () => {
          const run = await start();
          run.session.work(24);
          await run.check();
          run.session.work(7, "Still looking at one more thing.");
          let current = await run.check();
          assert.equal(current.state, "paused");
          // A queued budget saved before the accounting check cannot reach
          // the provider until the caller requests continuation again.
          await store.update("run", current.id, {
            budgetCents: 200,
            budgetResume: {
              requestId: randomUUID(),
              requestedAt: new Date().toISOString(),
            },
          });
          const previousBudget = run.session.budget;
          current = await run.check();
          assert.equal(current.state, "paused");
          assert.equal(current.budgetResume, undefined);
          assert.equal(run.session.budget, previousBudget);
          await changeRunBudget(store, current.id, {
            requestId: randomUUID(),
            expectedMaxCostCents: 200,
            maxCostCents: 200,
            resume: true,
          });
          current = await run.check();
          assert.equal(current.state, "running");
          // 195 cents for the session, with 29 held back for the next report.
          assert.equal(run.session.budget, 166);
          run.session.work(130);
          await run.check();
          assert.equal(run.session.budget, 195);
          assert.equal(run.session.requests.length, 2);
          run.session.work(5, run.report);
          await run.check();
          assert.equal((await run.bugs()).length, 1);
          await record("ignored, then resumed", run);
        },
      );

      await t.test(
        "a session without held-back money still pauses",
        async () => {
          const run = await start(40);
          run.session.work(31);
          assert.equal((await run.check()).state, "paused");
          assert.equal(run.session.requests.length, 0);
          await record("no money held back", run);
        },
      );

      await t.test("a hunt that stops early is sent back", async () => {
        const run = await start();
        run.session.work(2, run.nothing());
        let current = await run.check();
        assert.equal(current.state, "running");
        assert.equal(run.session.requests.length, 1);
        assert.match(run.session.requests[0]!, /keep testing/i);
        // The message was accepted, but its turn has not started or shown yet.
        run.session.status = "idle";
        assert.equal((await run.check()).state, "running");
        const message = run.session.events.pop()!;
        assert.equal((await run.check()).state, "running");
        assert.equal(run.session.requests.length, 1, "Lux asks once");
        run.session.events.push(message);
        run.session.status = "running";
        run.session.work(3, run.report);
        current = await run.check();
        assert.equal(current.state, "completed");
        assert.equal(current.stopReason, "Agent finished task");
        assert.equal((await run.bugs()).length, 1);
        assert(
          downloads.includes(`file_${run.session.id}`),
          "Files saved before Lux sent it back are kept",
        );
        await record("sent back, then found a bug", run);
      });

      await t.test("finding only known bugs is not enough", async () => {
        const run = await start();
        const known = JSON.parse(run.report);
        known.findings[0].duplicateOf = randomUUID();
        run.session.work(2, JSON.stringify(known));
        assert.equal((await run.check()).state, "running");
        assert.equal(run.session.requests.length, 1);
        run.session.work(2, run.report);
        assert.equal((await run.check()).state, "completed");
        assert.equal((await run.bugs()).length, 1);
        await record("only known bugs, then a new one", run);
      });

      await t.test("a hunt is sent back at most three times", async () => {
        const run = await start();
        for (let i = 1; i <= 3; i++) {
          run.session.work(1, run.nothing());
          assert.equal((await run.check()).state, "running");
          assert.equal(run.session.requests.length, i);
        }
        run.session.work(1, run.nothing());
        const current = await run.check();
        assert.equal(current.state, "completed");
        assert.equal(run.session.requests.length, 3);
        assert.match(current.vanillaResult!, /Not tested: Phone size/);
        await record("sent back three times", run);
      });

      await t.test("a hunt with good reason to stop is not", async () => {
        for (const [name, budget, spend, text] of [
          ["found a bug", 34, 2, "report"],
          ["nothing left to test", 34, 2, []],
          ["too little money left", 34, 21, ["Phone size"]],
        ] as const) {
          const run = await start(budget);
          run.session.work(
            spend,
            text === "report" ? run.report : run.nothing([...text]),
          );
          assert.equal((await run.check()).state, "completed", name);
          assert.equal(run.session.requests.length, 0, name);
          await record(name, run);
        }
        const late = await start(34, { deadline: Date.now() + 3 * 60000 });
        late.session.work(2, late.nothing());
        assert.equal((await late.check()).state, "completed");
        assert.equal(late.session.requests.length, 0);
        await record("too little time left", late);
        const blocked = await start();
        blocked.session.work(2, blocked.nothing(["Phone size"], ["No login"]));
        assert.equal((await blocked.check()).state, "blocked");
        assert.equal(blocked.session.requests.length, 0);
        await record("blocked", blocked);
        const noLogin = await start();
        noLogin.session.work(
          2,
          noLogin.nothing(["Saved diagrams"], ["No login"], true),
        );
        assert.equal((await noLogin.check()).state, "blocked");
        assert.equal(noLogin.session.requests.length, 0);
        await record("could not sign in", noLogin);
        const wrongAnswer = await start();
        wrongAnswer.session.work(
          2,
          wrongAnswer.nothing(["Saved diagrams"], ["No login"], false, []),
        );
        assert.equal((await wrongAnswer.check()).state, "blocked");
        await record("tested nothing, but answered no", wrongAnswer);
      });

      await t.test("a small gap does not block the run", async () => {
        const refused = "Lux refused the address /a%2Fb";
        const early = await start();
        early.session.work(2, early.nothing([refused], [refused], false));
        assert.equal((await early.check()).state, "running");
        assert.equal(early.session.requests.length, 1);
        await record("small gap, sent back", early);

        const late = await start(34, { deadline: Date.now() + 4 * 60000 });
        late.session.work(2, late.nothing([refused], [refused], false));
        const current = await late.check();
        assert.equal(current.state, "completed");
        assert.equal(current.error, undefined);
        assert.equal(current.stopReason, "Agent finished task");
        assert.match(current.vanillaResult!, /Could not test: Lux refused/);
        assert.doesNotMatch(current.vanillaResult!, /Blocked:/);
        await record("small gap, finished", late);
      });

      await t.test("the first empty report is not the last word", async () => {
        const run = await start();
        run.session.work(2, run.nothing());
        await run.check();
        run.session.work(22);
        assert.equal((await run.check()).state, "running");
        assert.equal(run.session.requests.length, 2);
        assert.match(run.session.requests[1]!, /final report/i);
        run.session.work(4, run.report);
        const current = await run.check();
        assert.equal(current.stopReason, "Reported at the spending limit");
        assert.equal((await run.bugs()).length, 1);
        await record("sent back, then reached the limit", run);
      });

      await t.test("sending a hunt back can fail", async () => {
        const refused = await start();
        refused.session.work(2, refused.nothing());
        refused.session.rejectMessages = true;
        assert.equal((await refused.check()).state, "completed");
        assert.equal(refused.session.requests.length, 0);
        await record("refused to continue", refused);
        const lost = await start();
        lost.session.work(2, lost.nothing());
        lost.session.failNextMessage = true;
        await assert.rejects(() => lost.check());
        assert.equal((await lost.check()).state, "running");
        assert.equal(lost.session.requests.length, 1);
        lost.session.work(2, lost.report);
        await lost.check();
        assert.equal((await lost.bugs()).length, 1);
        await record("lost request to continue", lost);
      });

      const ended = async (test: Awaited<ReturnType<typeof start>>) => {
        for (let check = 0; check < 3; check++) {
          const run = await test.check();
          if (run.completedAt) return run;
        }
        return test.run();
      };
      const saved = async (
        name: string,
        test: Awaited<ReturnType<typeof start>>,
        stopReason: string,
      ) => {
        const run = await ended(test);
        await record(name, test);
        assert.equal((await test.bugs()).length, 1, name);
        assert.equal(run.stopReason, stopReason);
        assert.equal(run.state, "completed");
        assert.equal(run.error, undefined);
        assert.deepEqual(run.coverage?.tested, ["Editing states"]);
        assert.match(run.vanillaResult!, /Two states share one name/);
      };

      await t.test("a stopped run keeps its finished report", async () => {
        const long = new Date(Date.now() - 31 * 60000).toISOString();
        for (const [stopReason, stop] of [
          [
            "Stopped by user",
            (run: Run) => command(store, run.id, "stop").then(() => {}),
          ],
          [
            "Time limit reached",
            (run: Run) =>
              store.update("run", run.id, { deadline: Date.now() - 1 }),
          ],
          [
            "Browser startup exceeded three minutes",
            (run: Run) =>
              store.update("run", run.id, { nativeBrowserStartedAt: long }),
          ],
          [
            "No progress for 30 minutes",
            (run: Run) => store.update("run", run.id, { progressAt: long }),
          ],
        ] as const) {
          const run = await start();
          await run.check();
          run.session.add("agent.message", {
            content: [{ type: "text", text: run.report }],
          });
          run.session.idle("end_turn");
          await stop(await run.run());
          await saved(`finished, then: ${stopReason}`, run, stopReason);
        }
      });

      await t.test("a report that uses up a stopped run's budget", async () => {
        const run = await start();
        run.session.work(24, run.report);
        await command(store, (await run.run()).id, "stop");
        await saved("stopped at the cap", run, "Stopped by user");
      });

      await t.test("a report written as the run is stopped", async () => {
        const run = await start();
        await run.check();
        run.session.lastMessage = run.report;
        await command(store, (await run.run()).id, "stop");
        await saved("finished during the stop", run, "Stopped by user");
      });

      await t.test("a report on a paused run", async () => {
        const run = await start();
        await run.check();
        await command(store, (await run.run()).id, "pause");
        run.session.work(2, run.report);
        assert.equal((await run.check()).state, "paused");
        await command(store, (await run.run()).id, "stop");
        await saved("paused, then stopped", run, "Stopped by user");
      });

      await t.test("a stopped run without a whole report", async () => {
        for (const message of ["Checking the canvas next.", "cut off"]) {
          const run = await start();
          run.session.lastMessage =
            message === "cut off" ? run.report.slice(0, -40) : message;
          await command(store, (await run.run()).id, "stop");
          const current = await ended(run);
          assert.equal(current.state, "stopped");
          assert.equal(current.error, undefined);
          assert.equal(current.vanillaResult, undefined);
          assert.equal((await run.bugs()).length, 0);
          await record(`stopped, no report: ${message}`, run);
        }
        const broken = await start();
        broken.session.work(2, JSON.stringify({ findings: [{}] }));
        await command(store, (await broken.run()).id, "stop");
        const current = await ended(broken);
        assert.equal(current.state, "stopped");
        assert.equal(current.stopReason, "Stopped by user");
        assert.match(current.error!, /report could not be saved/);
        await record("stopped, broken report", broken);
      });

      await t.test("a retried cleanup saves a report once", async () => {
        const run = await start();
        run.session.work(2, run.report);
        await command(store, (await run.run()).id, "stop");
        onDownload = () => {
          onDownload = undefined;
          throw new Error("Lost");
        };
        await assert.rejects(() => run.check());
        await saved("cleanup retried", run, "Stopped by user");
      });

      await t.test("a stopped fix check writes no bug report", async () => {
        const run = await start(34, {
          nativeCheck: {
            findingId: randomUUID(),
          } as unknown as Run["nativeCheck"],
        });
        run.session.work(2, run.report);
        await command(store, (await run.run()).id, "stop");
        assert.equal((await ended(run)).state, "stopped");
        assert.equal((await run.bugs()).length, 0);
        await record("stopped fix check", run);
      });

      await t.test("closing reads the ended session once", async () => {
        await store.query(
          "INSERT INTO lux_provider_keys(owner,provider,value,validated) VALUES($1,'anthropic',$2,true)",
          [store.owner, seal("synthetic-key", `${store.owner}:anthropic`)],
        );
        // These checks use the provider that production builds for the account.
        const finish = async (steps: number) => {
          const run = await start(60);
          for (let i = 0; i < steps; i++) run.session.add("agent.thinking");
          run.session.work(5, run.report);
          return run;
        };
        const saved = async (runId: string) =>
          (await store.forRun("evidence", runId, false)).map((e) => e.trace);
        const long = await finish(260);
        const id = (await long.run()).id;
        await reconcileVanillaRun(store, id);
        assert.equal((await long.run()).state, "completed");
        assert.equal((await long.bugs()).length, 1);
        assert(downloads.includes(`file_${long.session.id}`));
        assert(
          (await saved(id)).some(
            (trace) =>
              trace?.source === `provider-diagnostics:${long.session.id}` &&
              trace.status === "completed",
          ),
        );
        closing.push({
          historyPages: 3,
          historyRequests: long.session.historyReads,
          statusRequests: long.session.statusReads,
        });
        assert.equal(long.session.historyReads, 3, "one read of three pages");
        assert(long.session.statusReads <= 3);

        // An event that arrives while Lux copies files is still saved.
        const late = await finish(0);
        onDownload = () => {
          onDownload = undefined;
          late.session.add("agent.late");
        };
        const lateId = (await late.run()).id;
        await reconcileVanillaRun(store, lateId);
        const event = late.session.events.at(-1)!;
        assert.equal(event.type, "agent.late");
        assert(
          (await saved(lateId)).some(
            (trace) => trace?.source === `item:${late.session.id}:${event.id}`,
          ),
        );

        // A failed page is not reused, and the next check starts again.
        const broken = await finish(260);
        broken.session.failHistoryRead = 2;
        const brokenId = (await broken.run()).id;
        await assert.rejects(reconcileVanillaRun(store, brokenId));
        await reconcileVanillaRun(store, brokenId);
        assert.equal((await broken.run()).state, "completed");
        assert.equal((await broken.bugs()).length, 1);

        // The session has ended, but its history shows that only a moment later.
        const behind = await finish(0);
        behind.session.hideEndFromRead = 1;
        await reconcileVanillaRun(store, (await behind.run()).id);
        assert.equal((await behind.run()).state, "completed", "closes now");
        assert.equal((await behind.bugs()).length, 1);
        await record("closing with one read", long);
      });

      await t.test("a report between two scheduler ticks", async () => {
        await store.query(
          `UPDATE lux_records SET data=data||'{"state":"stopped"}' WHERE kind='run' AND data->>'state'='running'`,
        );
        // One report takes longer than the watch interval, one is shorter.
        const slow = await start();
        const quick = await start();
        const paused = await start(40);
        for (const [run, ms] of [
          [slow, 7000],
          [quick, 500],
        ] as const) {
          run.session.work(24);
          run.session.onRequest = () =>
            void setTimeout(() => {
              run.session.work(5, run.report);
            }, ms);
        }
        paused.session.work(31);
        const closed = new Set<typeof slow>();
        let readsOncePaused = 0;
        // Only this watch can close the runs here, and it ends before the
        // scheduler's next one-minute tick. Speed within it depends on load.
        const until = Date.now() + 50000;
        const watching = watchRunningRuns(until);
        while (closed.size < 2 && Date.now() < until) {
          for (const run of [slow, quick])
            if (!closed.has(run) && (await run.run()).state === "completed")
              closed.add(run);
          // The quick report closes a full look after the pause.
          if (closed.has(quick) && !closed.has(slow) && !readsOncePaused)
            readsOncePaused = paused.session.statusReads;
          await new Promise((done) => setTimeout(done, 100));
        }
        await watching;
        for (const run of [slow, quick]) {
          const current = await run.run();
          assert.equal(current.stopReason, "Reported at the spending limit");
          assert.equal((await run.bugs()).length, 1);
          assert.equal(run.session.requests.length, 1, "Lux asks once");
          assert(closed.has(run), "closed before the next scheduler tick");
        }
        assert.equal((await paused.run()).state, "paused");
        assert(readsOncePaused > 0);
        assert.equal(paused.session.statusReads, readsOncePaused);
        await record("slow report between ticks", slow);
        await record("quick report between ticks", quick);
        await database().end();
      });

      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/report-before-limit.json",
        JSON.stringify(
          {
            command:
              "LUX_TEST_DATABASE_URL=<disposable database> node --import ./test/offline-openai.ts --test test/report-before-limit.test.ts",
            runLimitCents: 45,
            cases: receipts,
            closing,
          },
          null,
          2,
        ),
      );
    } finally {
      storage.close();
      storage.closeAllConnections();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
