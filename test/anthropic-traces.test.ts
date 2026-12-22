// Failures: pagination redownloads history, evidence or redaction is lost,
// failed captures poison retries, snapshots cross sessions/provider instances,
// concurrent/nested captures overwrite each other, or async work keeps a stale
// snapshot after capture ends; a session that stopped at its budget never counts
// as complete, so cleanup retries for minutes and reports lost evidence; one that
// still runs counts as complete; the end of a turn is lost when work resumes
// after the budget rises. Provider HTTP is synthetic; SDK, adapter, trace
// capture and SQLite persistence are real.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { captureSessionTrace } from "../src/traces.ts";

const message = (id: string) => ({
  id,
  type: "user.message",
  processed_at: "2026-11-28T00:00:00Z",
  content: [{ type: "text", text: "Synthetic private-test-secret" }],
});
const idle = (id: string) => ({
  id,
  type: "session.status_idle",
  processed_at: "2026-11-28T00:00:02Z",
  stop_reason: { type: "end_turn" },
});
const session = (id: string) => ({
  id,
  agent: { id: "agent_test", model: { id: "claude-sonnet-5-5" }, system: null },
  status: "idle",
  created_at: "2026-11-28T00:00:00Z",
  metadata: {},
  usage: { input_tokens: 20, output_tokens: 10 },
});

test("Anthropic trace capture reads one history snapshot and retains all evidence through retries", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lux-anthropic-trace-"));
  const store = new Store(directory);
  const api = new AnthropicAgentsAPI("synthetic");
  const events: object[] = Array.from({ length: 201 }, (_, i) =>
    i === 200
      ? idle(`event-${i}`)
      : {
          ...message(`event-${i}`),
          type: i ? "agent.message" : "user.message",
        },
  );
  let historyRequests = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init),
        url = new URL(request.url);
      assert.equal(url.hostname, "api.anthropic.com");
      assert.equal(request.method, "GET");
      if (url.pathname.endsWith("/events")) {
        historyRequests++;
        const start = Number(url.searchParams.get("page") || 0),
          end = start + 100;
        return Response.json({
          data: events.slice(start, end),
          next_page: end < events.length ? String(end) : null,
        });
      }
      assert.equal(url.pathname, "/v1/sessions/sesn_test");
      return Response.json(session("sesn_test"));
    },
  );
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ name: "Trace", origin: "https://example.test" }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        name: "Trace",
        task: "Synthetic trace",
        mode: "first",
      }),
    );
    const run = await new Runner(store, new AgentsAPI("synthetic")).startRun(
      agent.id,
    );
    const current = {
      id: "sesn_test",
      status: "idle",
      created_at: 1,
      required_actions: [],
      usage: null,
      error: null,
      metadata: {},
      agent: {
        id: "agent_test",
        model: "claude-sonnet-5-5",
        instructions: null,
      },
    } as Awaited<ReturnType<AgentsAPI["retrieve"]>>;
    const capture = () =>
      captureSessionTrace(store, run, api, current, ["private-test-secret"]);
    assert.equal(await capture(), true);
    const evidence = store.forRun("evidence", run.id);
    assert.equal(evidence.length, 203);
    assert.deepEqual(
      evidence
        .filter((e) => e.trace?.itemId)
        .map((e) => e.trace!.itemId)
        .sort(),
      events.map((e) => (e as { id: string }).id).sort(),
    );
    assert(!JSON.stringify(evidence).includes("private-test-secret"));
    assert.equal(
      historyRequests,
      3,
      "three history pages are fetched once for the whole capture",
    );
    const initialRequests = historyRequests;
    // A failed persistence write must end the snapshot. A later retry must see
    // events that arrived after that failure, without duplicating old evidence.
    events.push(message("next-turn"), idle("next-idle"));
    const failure = t.mock.method(store, "insert", () => {
      throw new Error("Interrupted trace storage");
    });
    await assert.rejects(capture, /Interrupted trace storage/);
    failure.mock.restore();
    assert.equal(historyRequests, initialRequests + 3);
    events.push(message("latest-turn"), idle("latest-idle"));
    assert.equal(await capture(), true);
    const saved = store.forRun("evidence", run.id);
    assert(saved.some((e) => e.trace?.itemId === "latest-idle"));
    assert.equal(saved.filter((e) => e.trace?.itemId === "event-0").length, 1);
    assert.equal(historyRequests, initialRequests + 6);
    await mkdir("test-results/anthropic-traces", { recursive: true });
    await writeFile(
      "test-results/anthropic-traces/receipt.json",
      JSON.stringify(
        {
          command:
            "node --import ./test/offline-openai.ts --test test/anthropic-traces.test.ts",
          environment:
            "synthetic provider HTTP and real SQLite; no paid requests",
          sourceEvents: 201,
          sourceHistoryPages: 3,
          historyRequests: initialRequests,
          evidenceRecords: evidence.length,
          allEventIdsRetained: true,
          redactionPreserved: true,
          interruptedCaptureRecovered: true,
          laterCaptureSeesNewEvents: true,
        },
        null,
        2,
      ),
    );
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Anthropic trace snapshots isolate instances and sessions and expire after success or failure", async (t) => {
  const api = new AnthropicAgentsAPI("account-a"),
    other = new AnthropicAgentsAPI("account-b");
  let requests = 0,
    fail = false;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init),
        url = new URL(request.url);
      assert.equal(url.hostname, "api.anthropic.com");
      assert(url.pathname.endsWith("/events"));
      requests++;
      if (fail)
        return Response.json(
          { error: { type: "api_error", message: "Synthetic failure" } },
          { status: 503 },
        );
      const owner = request.headers.get("authorization")!.split(" ")[1];
      const id = url.pathname.split("/").at(-2);
      return Response.json({
        data: [message(`${owner}:${id}:${requests}`)],
        next_page: null,
      });
    },
  );
  const read = async (client = api, id = "shared") => {
    const page = await client.listItems(
      id,
      { limit: 100, order: "asc" },
      { timeout: 1000 },
    );
    const itemId = page.data[0]!.id;
    assert(itemId);
    return itemId;
  };
  await api.withTraceSnapshot("shared", async () => {
    const [first, second] = await Promise.all([read(), read()]);
    assert.equal(first, second, "concurrent reads share the in-flight fetch");
    assert.equal(requests, 1);
    assert.match(await read(other), /^account-b:/);
    assert.notEqual(await read(api, "different"), await read(api, "different"));
    await api.withTraceSnapshot("shared", async () => {
      assert.notEqual(await read(), first);
    });
    assert.equal(
      await read(),
      first,
      "nested scopes restore the outer snapshot",
    );
  });
  assert.notEqual(await read(), await read(), "standalone reads stay fresh");
  const beforeConcurrent = requests;
  const values = await Promise.all(
    [1, 2].map(() =>
      api.withTraceSnapshot("shared", async () => {
        const first = await read();
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(await read(), first);
        return first;
      }),
    ),
  );
  assert.notEqual(values[0], values[1]);
  assert.equal(requests, beforeConcurrent + 2);
  await assert.rejects(
    () =>
      api.withTraceSnapshot("shared", async () => {
        await read();
        throw new Error("Interrupted capture");
      }),
    /Interrupted capture/,
  );
  const afterFailure = requests;
  await api.withTraceSnapshot("shared", read);
  assert.equal(requests, afterFailure + 1);
  fail = true;
  await assert.rejects(() => api.withTraceSnapshot("shared", read));
  fail = false;
  await api.withTraceSnapshot("shared", read);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let late!: Promise<string>, initial!: string;
  await api.withTraceSnapshot("shared", async () => {
    initial = await read();
    late = (async () => {
      await gate;
      return read();
    })();
  });
  release();
  assert.notEqual(
    await late,
    initial,
    "async descendants cannot keep an expired snapshot",
  );
});

test("a session paused at its budget has a complete trace and can still resume", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lux-paused-trace-"));
  const store = new Store(directory);
  const api = new AnthropicAgentsAPI("synthetic");
  const events: object[] = [
    message("task"),
    { ...message("answer"), type: "agent.message" },
    { ...idle("paused"), stop_reason: { type: "budget_reached" } },
  ];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(new Request(input).url);
    assert.equal(url.hostname, "api.anthropic.com");
    return Response.json(
      url.pathname.endsWith("/events")
        ? { data: events, next_page: null }
        : session("sesn_paused"),
    );
  });
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ name: "Trace", origin: "https://example.test" }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, mode: "first" }),
    );
    const run = await new Runner(store, new AgentsAPI("synthetic")).startRun(
      agent.id,
    );
    const paused = await api.retrieve("sesn_paused", false);
    assert.equal(paused.budgetReached, true);
    const capture = (status = paused.status) =>
      captureSessionTrace(store, run, api, { ...paused, status }, []);
    const turns = () =>
      store
        .forRun("evidence", run.id)
        .filter((e) => e.trace?.type === "turn")
        .map((e) => e.trace!.status);

    assert.equal(await capture("in_progress"), false, "Work can continue");
    assert.equal(await capture(), true, "Nothing more can arrive");
    assert.deepEqual(turns(), ["waiting"]);

    // The budget rises, and the same turn goes on to its end.
    events.push(
      { ...message("more"), type: "agent.message" },
      idle("finished"),
    );
    assert.equal(await capture(), true);
    assert.deepEqual(turns(), ["waiting", "completed"]);
    assert(
      store.forRun("evidence", run.id).some((e) => e.trace?.itemId === "more"),
    );
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
