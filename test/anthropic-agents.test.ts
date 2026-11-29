// Failure cases: cross-provider IDs reach OpenAI; session creation is repeated
// after a lost response; idle input waits are mistaken for completed reports;
// cancellation leaves a paid sandbox running; artifacts or usage are lost;
// credentials leak through errors; missing keys cause a provider fallback.
import assert from "node:assert/strict";
import test from "node:test";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";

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
  assert.match(await api.finalAnswer("sesn_test", turn!.id), /findings/);
  await api.delete("sesn_test");
  assert(
    requests.some(
      (r) => r.method === "DELETE" && r.path === "/v1/sessions/sesn_test",
    ),
  );
  assert(!requests.some((r) => r.path.includes("openai")));
});
