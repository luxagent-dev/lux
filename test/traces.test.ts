// Failure modes: lost pages, unfinished items skipped, duplicate capture, leaked
// credentials or encrypted content, incorrect parent links, invented timing,
// oversized payloads, and deletion before the final page is saved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { retainedEvidence } from "../src/workspace-data.ts";
import { dataPrivacyInput } from "../src/workspace-data-inputs.ts";
import { describeTrace } from "../web/trace-model.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import {
  captureSessionTrace,
  captureProviderDiagnostics,
  saveTrace,
  traceExport,
  traceStep,
} from "../src/traces.ts";

test("small and split messages round-trip under the workspace email policy", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-trace-email-"));
  const store = new Store(directory);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin: "https://example.test" }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
    );
    const run = await new Runner(store).startRun(agent.id);
    const text =
      'Contacts:\nsplit@example.test\tnext@example.test\r\n"quoted@example.test"';
    const redacted = 'Contacts:\n[redacted]\t[redacted]\r\n"[redacted]"';
    const message = (text: string, masked = false) => ({
      content: [{ text }],
      id: "message-1",
      data: { count: 2, active: true, note: null, path: "a\\b" },
      // Two address keys must not overwrite each other or an existing label.
      labels: {
        [masked ? "[redacted] 2" : "a@example.test"]: "first",
        [masked ? "[redacted] 3" : "b@example.test"]: "second",
        "[redacted]": "other",
      },
    });
    const boundary = 30000;
    const retention = {
      owner: "workspace:test",
      query: async () =>
        assert.fail("The fixture supplies the privacy settings"),
    };
    // Place the first @ at the start of the second part before redaction.
    const padding = " ".repeat(
      boundary - JSON.stringify(message(text)).indexOf("@"),
    );
    for (const enabled of [false, true]) {
      if (enabled) store.shouldRedactTraceEmails = () => true;
      const privacy = dataPrivacyInput.parse({ redactEmails: enabled });
      for (const prefix of ["", padding]) {
        const code = " @scope/pkg\n@pytest.fixture\t@app.route\u0001@demo.test";
        const payload = message(prefix + text + code);
        const original = JSON.stringify(payload);
        if (prefix) assert.equal(original[boundary], "@");
        const trace = traceStep(run, `email:${prefix.length}:${enabled}`, {
          name: "Message",
          type: "message",
          itemId: payload.id,
          status: "completed",
          timing: "observed",
        });
        const expectedText = prefix + (enabled ? redacted : text) + code;
        const expected = message(expectedText, enabled);
        const saved = await saveTrace(store, run, trace, payload);
        const loaded = store.get("evidence", saved.id);
        const body = JSON.stringify(expected);
        // PostgreSQL applies retention to each upload before reassembly.
        const retained = await retainedEvidence(retention, saved, privacy);
        assert.equal(retained.observation.body, saved.observation.body);
        assert.equal(JSON.stringify(payload), original);
        assert.deepEqual(JSON.parse(loaded.observation.body!), expected);
        const encoded = enabled
          ? body
              .replace("@pytest", "\\u0040pytest")
              .replace("@app", "\\u0040app")
              .replace("@demo", "\\u0040demo")
          : original;
        assert.equal(loaded.observation.body, encoded);
        assert.equal(describeTrace(loaded).output, expectedText);
        assert.equal(loaded.id, saved.id);
        assert.equal(loaded.runId, run.id);
        assert.equal(loaded.trace?.traceId, trace.traceId);
        assert.equal(loaded.trace?.spanId, trace.spanId);
        assert.equal(loaded.trace?.itemId, payload.id);
        assert.equal(saved.observation.body, encoded.slice(0, boundary));
        if (!prefix) {
          assert.equal(loaded.trace?.parts, undefined);
          assert.equal(loaded.trace?.payloadHash, undefined);
          continue;
        }
        assert(loaded.trace?.parts);
        assert.equal(loaded.trace.parts.length, 1);
        const part = store.get("evidence", loaded.trace.parts[0]!);
        assert.equal(part.trace?.fragmentOf, trace.spanId);
        const retainedPart = await retainedEvidence(retention, part, privacy);
        assert.equal(retainedPart.observation.body, encoded.slice(boundary));
        assert.equal(
          loaded.trace.payloadHash,
          createHash("sha256").update(encoded).digest("hex"),
        );
      }
    }
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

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
      id: "browser-attempt-1",
      turn_id: "turn-1",
      type: "computer_use_call",
      title: "Opening Stripe Docs",
      status: "failed",
      input: {
        url: "https://docs.stripe.com",
        password: "private-login-value",
      },
      error: { message: "net::ERR_CONNECTION_TIMED_OUT private-login-value" },
      output: null,
      started_at: 102,
      completed_at: 103,
    },
    {
      id: "browser-attempt-2",
      turn_id: "turn-1",
      type: "computer_use_call",
      title: "Retrying Stripe Docs",
      status: "failed",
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
    const browser = evidence.find(
      (item) => item.trace?.itemId === "browser-attempt-1",
    )!;
    assert.equal(browser.trace?.name, "Opening Stripe Docs");
    assert.equal(browser.trace?.startedAt, 102000);
    assert.equal(browser.trace?.endedAt, 103000);
    assert.equal(browser.trace?.timing, "provider");
    assert.deepEqual(browser.trace?.diagnostics, {
      input: "provided",
      output: "unavailable",
      error: "provided",
    });
    assert.match(browser.trace?.preview || "", /ERR_CONNECTION_TIMED_OUT/);
    const retry = evidence.find(
      (item) => item.trace?.itemId === "browser-attempt-2",
    )!;
    assert.deepEqual(retry.trace?.diagnostics, {
      input: "unavailable",
      output: "unavailable",
      error: "unavailable",
    });
    assert.equal(retry.trace?.timing, "observed");
    assert.equal(retry.trace?.startedAt, undefined);
    assert.match(
      retry.trace?.preview || "",
      /Provider supplied no error details/,
    );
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

// Provider trace reads may be unpublished, forbidden, oversized or unavailable.
// None may silently lose evidence or keep a paid sandbox alive indefinitely.
test("provider diagnostics retain redacted export and explicit read gaps", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lux-provider-trace-"));
  const store = new Store(directory);
  const api = new AgentsAPI("sk-test-only");
  let forbidden = false;
  t.mock.method(globalThis, "fetch", async () =>
    forbidden
      ? Response.json({ error: { message: "Forbidden" } }, { status: 403 })
      : Response.json({
          data: [
            {
              id: "turn-1",
              session_id: "session-1",
              otlp: {
                resourceSpans: [
                  {
                    error: "net::ERR_CONNECTION_TIMED_OUT private-login-value",
                    input: { password: "private-login-value" },
                  },
                ],
              },
            },
          ],
          has_more: false,
        }),
  );
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin: "https://example.test" }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
    );
    const run = await new Runner(store).startRun(agent.id);
    await captureProviderDiagnostics(store, run, api, "session-1", [
      "private-login-value",
    ]);
    let evidence = store.forRun("evidence", run.id);
    assert.equal(evidence.length, 1);
    assert.match(evidence[0]!.observation.body!, /ERR_CONNECTION_TIMED_OUT/);
    assert(!evidence[0]!.observation.body!.includes("private-login-value"));
    await captureProviderDiagnostics(store, run, api, "session-1", []);
    assert.equal(store.forRun("evidence", run.id).length, 1);
    forbidden = true;
    await captureProviderDiagnostics(store, run, api, "session-2", []);
    evidence = store.forRun("evidence", run.id);
    assert.equal(evidence.length, 2);
    assert.match(evidence[1]!.observation.body!, /403/);
    assert.equal(evidence[1]!.trace?.status, "unavailable");
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
