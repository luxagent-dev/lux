// Failure modes: lost pages, unfinished items skipped, duplicate capture, leaked
// credentials or encrypted content, incorrect parent links, invented timing,
// oversized payloads, and deletion before the final page is saved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { captureSessionTrace, traceExport } from "../src/traces.ts";

test("session pages and tool execution produce a complete, private trace", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lux-trace-"));
  const store = new Store(directory);
  const api = new AgentsAPI("sk-test-only");
  const runner = new Runner(store, api);
  let pending = true;
  const items = [
    {
      id: "message-1",
      turn_id: "turn-1",
      type: "message",
      role: "user",
      status: "completed",
      content: [{ type: "input_text", text: "Use private-login-value" }],
    },
    {
      id: "message-2",
      turn_id: "turn-1",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [
        { type: "output_text", text: "Checking login." },
        {
          type: "encrypted_content",
          encrypted_content: "encrypted-private-value",
        },
      ],
    },
    {
      id: "call-1",
      turn_id: "turn-1",
      call_id: "call-1",
      type: "function_call",
      name: "unknown_tool",
      status: "completed",
      arguments: { password: "private-login-value" },
    },
    {
      id: "output-1",
      turn_id: "turn-1",
      call_id: "call-1",
      type: "function_call_output",
      status: "failed",
      error: "Invalid tool",
      output: null,
    },
    {
      id: "message-3",
      turn_id: "turn-1",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "x".repeat(80000) }],
    },
  ];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/items")) {
      assert.equal(url.searchParams.get("order"), "asc");
      const cursor = url.searchParams.get("after");
      const offset = cursor
        ? items.findIndex((item) => item.id === cursor) + 1
        : 0;
      const data = items
        .slice(offset, offset + 2)
        .map((item) =>
          pending && item.id === "call-1"
            ? { ...item, status: "in_progress" }
            : item,
        );
      return Response.json({ data, has_more: offset + 2 < items.length });
    }
    assert(url.pathname.endsWith("/turns"));
    return Response.json({
      data: [
        {
          id: "turn-1",
          created_at: 100,
          started_at: 101,
          completed_at: pending ? null : 105,
          status: pending ? "waiting" : "completed",
          usage: { input_tokens: 12, output_tokens: 8 },
          error: null,
        },
      ],
      has_more: false,
    });
  });
  api.client = api.client.withOptions({ fetch: globalThis.fetch });
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ name: "Trace", origin: "https://example.test" }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Trace",
        task: "Check login",
      }),
    );
    let run = await runner.startRun(agent.id);
    run = store.update("run", run.id, {
      sessionId: "session-1",
      explorerSessionId: "session-1",
      state: "running",
    });
    const session = {
      id: "session-1",
      status: "running",
      created_at: 100,
    } as unknown as Awaited<ReturnType<AgentsAPI["retrieve"]>>;
    assert.equal(
      await captureSessionTrace(store, run, api, session, [
        "private-login-value",
      ]),
      false,
    );
    let evidence = store.forRun("evidence", run.id);
    assert(evidence.some((item) => item.trace?.itemId === "message-2"));
    assert(!evidence.some((item) => item.trace?.itemId === "output-1"));
    pending = false;
    assert.equal(
      await captureSessionTrace(
        store,
        run,
        api,
        { ...session, status: "idle" },
        ["private-login-value"],
      ),
      true,
    );
    evidence = store.forRun("evidence", run.id);
    const count = evidence.length;
    await captureSessionTrace(store, run, api, { ...session, status: "idle" }, [
      "private-login-value",
    ]);
    assert.equal(store.forRun("evidence", run.id).length, count);
    const saved = JSON.stringify(evidence);
    assert(!saved.includes("private-login-value"));
    assert(!saved.includes("encrypted-private-value"));
    const large = evidence.find((item) => item.trace?.itemId === "message-3")!;
    assert.equal(
      JSON.parse(store.get("evidence", large.id).observation.body!).content[0]
        .text.length,
      80000,
    );
    assert(large.trace?.parts?.length);
    const turn = evidence.find(
      (item) =>
        item.trace?.type === "turn" && item.trace.status === "completed",
    )!;
    assert.equal(turn.trace?.startedAt, 101000);
    assert.equal(turn.trace?.endedAt, 105000);
    assert(
      evidence
        .filter((item) => item.trace?.itemId)
        .every((item) => item.trace?.parentId === turn.trace?.spanId),
    );
    api.result = async () => {};
    await runner.execute(run, {
      type: "function_call",
      turn_id: "turn-1",
      call_id: "local-call",
      name: "unknown_tool",
      arguments: {},
    });
    evidence = store.forRun("evidence", run.id);
    const failed = evidence.find(
      (item) =>
        item.trace?.callId === "local-call" && item.trace.status === "failed",
    )!;
    assert(failed);
    assert(failed.trace!.endedAt! >= failed.trace!.startedAt!);
    await runner.execute(run, {
      type: "function_call",
      turn_id: "turn-1",
      call_id: "local-call",
      name: "unknown_tool",
      arguments: {},
    });
    assert.equal(store.forRun("evidence", run.id).length, evidence.length);
    const exported = traceExport(run, evidence);
    const spans = exported.resourceSpans[0]!.scopeSpans[0]!.spans;
    assert(spans.some((span) => span.status.code === 2));
    assert(
      spans.every(
        (span) =>
          /^[a-f0-9]{32}$/.test(span.traceId) &&
          /^[a-f0-9]{16}$/.test(span.spanId),
      ),
    );
    assert(
      spans.every(
        (span) =>
          !span.parentSpanId ||
          spans.some((parent) => parent.spanId === span.parentSpanId),
      ),
    );
    assert(!JSON.stringify(exported).includes("private-login-value"));
  } finally {
    await runner.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
