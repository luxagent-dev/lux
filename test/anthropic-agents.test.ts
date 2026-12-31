// Failure cases: cross-provider IDs reach OpenAI; session creation is repeated
// after a lost response; idle input waits are mistaken for completed reports;
// cancellation leaves a paid sandbox running; artifacts or usage are lost;
// credentials leak through errors; missing keys cause a provider fallback.
import assert from "node:assert/strict";
import test from "node:test";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";

// Budget recovery failures: budget idle is reported as failure; a retry resets
// spending or creates a session; an unchanged cap restarts work; cap updates
// lose the five-cent reserve; an interrupted session receives no continuation.
test("Anthropic budget pauses keep the session and reconcile a raised cap", async (t) => {
  let amount = "20";
  let status = "idle";
  const writes: unknown[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.endsWith("/events"))
        return Response.json({
          data: [
            {
              id: "evt_user",
              type: "user.message",
              content: [{ type: "text", text: "Test" }],
              processed_at: "2026-12-01T00:00:00Z",
            },
            {
              id: "evt_budget",
              type: "session.status_idle",
              stop_reason: { type: "budget_reached" },
              processed_at: "2026-12-01T00:00:01Z",
            },
          ],
          has_more: false,
        });
      assert.equal(path, "/v1/sessions/sesn_budget");
      if (request.method === "POST") {
        const body = await request.json();
        writes.push(body);
        amount = body.budget.max_list_cost.amount;
        status = "running";
      }
      return Response.json({
        id: "sesn_budget",
        agent: {
          id: "agent_budget",
          model: { id: "claude-sonnet-5-5" },
          system: null,
        },
        environment_id: "env_budget",
        status,
        created_at: "2026-12-01T00:00:00Z",
        metadata: {},
        usage: { input_tokens: 100, output_tokens: 20, active_seconds: 1 },
        budget: { type: "limit", max_list_cost: { amount, currency: "USD" } },
      });
    },
  );
  const api = new AnthropicAgentsAPI("test-key");
  assert.equal(api.supportsBudgetResume, true);
  const paused = await api.retrieve("sesn_budget", false);
  assert.equal(paused.budgetReached, true);
  assert.equal(paused.budgetCents, 20);
  assert.equal((await api.latestTurn("sesn_budget"))?.status, "waiting");
  await api.setBudget("sesn_budget", 200);
  await api.setBudget("sesn_budget", 200);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], {
    budget: {
      type: "limit",
      max_list_cost: { amount: "195", currency: "USD" },
    },
  });
  assert.equal(
    (await api.retrieve("sesn_budget", false)).budgetReached,
    undefined,
  );
});

test("Anthropic sessions preserve native lifecycle, usage, events, and cleanup", async (t) => {
  const requests: { method: string; path: string; body: any }[] = [];
  let status = "running";
  const session = () => ({
    id: "sesn_test",
    agent: {
      id: "agent_test",
      model: { id: "claude-sonnet-5-5" },
      system: null,
    },
    environment_id: "env_test",
    status,
    created_at: "2026-11-28T00:00:00Z",
    metadata: { lux_attempt: "attempt_test" },
    usage: {
      input_tokens: 20,
      cache_read_input_tokens: 5,
      output_tokens: 10,
      active_seconds: 2,
    },
  });
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      assert.equal(
        request.headers.get("authorization"),
        "Bearer test-anthropic-key",
      );
      assert.match(
        request.headers.get("anthropic-beta") || "",
        /managed-agents/,
      );
      const path = new URL(request.url).pathname;
      const body =
        request.method === "POST"
          ? JSON.parse((await request.text()) || "{}")
          : undefined;
      requests.push({ method: request.method, path, body });
      if (path.endsWith("/events") && request.method === "POST") {
        if (body.events[0].type === "user.interrupt") status = "idle";
        return Response.json({ data: [], has_more: false });
      }
      if (path.endsWith("/events"))
        return Response.json({
          data: [
            {
              id: "evt_user",
              type: "user.message",
              content: [{ type: "text", text: "Test" }],
              processed_at: "2026-11-28T00:00:00Z",
            },
            {
              id: "evt_message",
              type: "agent.message",
              content: [
                { type: "text", text: '{"findings":[],"blockers":[]}' },
              ],
              processed_at: "2026-11-28T00:00:01Z",
            },
            {
              id: "evt_idle",
              type: "session.status_idle",
              stop_reason: { type: "end_turn" },
              processed_at: "2026-11-28T00:00:02Z",
            },
          ],
          has_more: false,
        });
      if (path === "/v1/sessions")
        return Response.json({ data: [session()], has_more: false });
      if (path === "/v1/sessions/sesn_test")
        return Response.json(
          request.method === "DELETE"
            ? { id: "sesn_test", type: "session_deleted" }
            : session(),
        );
      if (path === "/v1/sessions/sesn_test/archive")
        return Response.json(session());
      if (
        path === "/v1/agents/agent_test/archive" ||
        path === "/v1/agents/agent_test" ||
        path === "/v1/environments/env_test"
      )
        return Response.json({ id: path.split("/").at(-1) });
      throw new Error(`Unexpected ${request.method} ${path}`);
    },
  );
  const api = new AnthropicAgentsAPI("test-anthropic-key");
  const current = await api.retrieve("sesn_test", false);
  assert.equal(current.status, "in_progress");
  assert.equal(current.usage?.input_tokens, 25);
  assert.equal(current.usage?.input_tokens_details.cached_tokens, 5);
  assert.equal(
    (await api.findAttempt("attempt_test", Date.parse("2026-11-28T00:00:00Z")))
      ?.id,
    "sesn_test",
  );
  await api.cancel("sesn_test");
  assert.equal((await api.retrieve("sesn_test", false)).status, "idle");
  const turn = await api.latestTurn("sesn_test");
  assert.equal(turn?.status, "completed");
  assert.match(await api.finalAnswer("sesn_test", turn.id), /findings/);
  await api.delete("sesn_test");
  assert(
    requests.some(
      (r) => r.method === "DELETE" && r.path === "/v1/sessions/sesn_test",
    ),
  );
  assert(!requests.some((r) => r.path.includes("openai")));
});

// Failures: latestTurn reads every history page twice, selects an older turn,
// drops pending tools or terminal states, reuses stale history between calls,
// or accepts a partial history after the bounded read limit.
// Event                     | Condition            | Derived turn
// user.message              | no terminal event    | in_progress
// session.status_idle       | end_turn             | completed
// session.status_idle       | requires_action      | waiting
// session.status_idle       | other stop reason    | failed
// user.interrupt            | even after idle      | cancelled
// session.status_terminated | failed session       | failed
import { mkdir, writeFile } from "node:fs/promises";

test("Anthropic latest turn reads each history page once and preserves fresh turn states", async (t) => {
  let status = "idle";
  let tail: any[] = [];
  let sessionReads = 0;
  const cursors: (string | null)[] = [];
  const event = (id: string, type: string, fields: object = {}) => ({
    id,
    type,
    processed_at: "2026-11-28T00:00:02Z",
    ...fields,
  });
  const message = (id: string) =>
    event(id, "user.message", {
      content: [{ type: "text", text: "Test" }],
    });
  const idle = (type: string) =>
    event("idle", "session.status_idle", {
      stop_reason: {
        type,
        ...(type === "requires_action" ? { event_ids: ["tool"] } : {}),
      },
    });
  let unlimited = false;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      assert.equal(url.hostname, "api.anthropic.com");
      assert.equal(request.method, "GET");
      if (url.pathname.endsWith("/events")) {
        const after = url.searchParams.get("page");
        cursors.push(after);
        return Response.json({
          data: unlimited
            ? [message(`page-${cursors.length}`)]
            : after
              ? tail
              : [message("old"), idle("end_turn")],
          next_page: unlimited
            ? `page-${cursors.length}`
            : after
              ? null
              : "idle",
        });
      }
      assert.equal(url.pathname, "/v1/sessions/sesn_test");
      sessionReads++;
      return Response.json({
        id: "sesn_test",
        status,
        created_at: "2026-11-28T00:00:00Z",
        agent: {
          id: "agent_test",
          model: { id: "claude-sonnet-5-5" },
          system: null,
        },
        usage: { input_tokens: 20, output_tokens: 10 },
        metadata: {},
      });
    },
  );
  const api = new AnthropicAgentsAPI("synthetic-test-key");
  const scenarios = [
    { status: "idle", events: [idle("end_turn")], expected: "completed" },
    {
      status: "idle",
      events: [
        event("tool", "agent.custom_tool_use", {
          name: "echo",
          input: { value: "ok" },
        }),
        idle("requires_action"),
      ],
      expected: "waiting",
    },
    { status: "idle", events: [idle("max_tokens")], expected: "failed" },
    {
      status: "idle",
      events: [event("interrupt", "user.interrupt"), idle("end_turn")],
      expected: "cancelled",
    },
    { status: "running", events: [], expected: "in_progress" },
    {
      status: "terminated",
      events: [event("terminated", "session.status_terminated")],
      expected: "failed",
    },
  ];
  for (const [index, scenario] of scenarios.entries()) {
    status = scenario.status;
    const turnId = `new-${index}`;
    tail = [message(turnId), ...scenario.events];
    cursors.length = 0;
    const before = sessionReads;
    const turn = await api.latestTurn("sesn_test");
    assert.equal(
      turn?.id,
      turnId,
      "each call sees the new turn on the final page",
    );
    assert.equal(turn?.status, scenario.expected);
    assert.equal(sessionReads - before, 1);
    assert.deepEqual(cursors, [null, "idle"], "each history page is read once");
    if (scenario.expected === "waiting") {
      const session = await api.retrieve("sesn_test", false);
      assert.equal(session.status, "requires_action");
      assert.deepEqual(session.required_actions, [
        {
          type: "function_call",
          call_id: "tool",
          name: "echo",
          arguments: { value: "ok" },
          turn_id: turnId,
        },
      ]);
    }
  }
  unlimited = true;
  cursors.length = 0;
  const newest = await api.latestTurn("sesn_test");
  assert.equal(newest?.id, "page-22", "the newest turn is read directly");
  assert.equal(
    cursors.length,
    22,
    "an oversized history stops at the existing limit plus one recent page",
  );
  await mkdir("test-results/anthropic-turn-history", { recursive: true });
  await writeFile(
    "test-results/anthropic-turn-history/receipt.json",
    JSON.stringify(
      {
        command:
          "node --import ./test/offline-openai.ts --test test/anthropic-agents.test.ts",
        environment: "synthetic provider HTTP; no paid requests",
        historyPages: 2,
        historyRequestsPerLatestTurn: 2,
        sessionRequestsPerLatestTurn: 1,
        states: scenarios.map((s) => s.expected),
        pendingToolsPreserved: true,
        laterCallsSeeNewTurns: true,
        boundedHistoryRejectionPreserved: true,
      },
      null,
      2,
    ),
  );
});

test("Claude session deletion finishes before tracked resource cleanup", async (t) => {
  const calls: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      calls.push(request.method + " " + path);
      if (path === "/v1/environments/env_test")
        return Response.json({ id: "env_test" });
      return Response.json({
        id: "sesn_test",
        agent: {
          id: "agent_test",
          model: { id: "claude-sonnet-5-5" },
          system: null,
        },
        environment_id: "env_test",
        status: "idle",
        created_at: "2026-11-28T00:00:00Z",
        metadata: {},
        usage: { input_tokens: 20, output_tokens: 10, active_seconds: 2 },
      });
    },
  );
  const api = new AnthropicAgentsAPI("test-anthropic-key");
  let ready = false;
  const closed: string[] = [];
  api.resources = {
    remember: async () => assert.fail("Unexpected resource"),
    pending: async () => {
      if (!ready) throw new Error("Cleanup pending");
      return [{ kind: "environment", id: "env_test" }];
    },
    closed: async (id) => {
      closed.push(id);
    },
  };
  await api.delete("sesn_test");
  assert.equal(calls.at(-1), "DELETE /v1/sessions/sesn_test");
  await assert.rejects(api.cleanupAttempt(), /Cleanup pending/);
  ready = true;
  await api.cleanupAttempt();
  assert.deepEqual(closed, ["env_test"]);
  assert.equal(calls.at(-1), "DELETE /v1/environments/env_test");
});
