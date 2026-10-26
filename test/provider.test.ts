import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentsAPI, providerTurnError } from "../src/provider.ts";

// Failure cases: no error object, an empty message, or credentials in a cause.
test("provider turn errors keep the category and redact credentials", () => {
  assert.equal(providerTurnError(null), "OpenAI agent session failed.");
  assert.equal(
    providerTurnError({
      code: "usage_limit_exceeded",
      message: "Billing limit reached. Bearer private-key",
    }),
    "OpenAI usage_limit_exceeded: Billing limit reached. Bearer [redacted]",
  );
});

const transportError =
  'HTTP 424: {"detail":{"developer_message":"The managed agent session has no active turn"}}';

test("only complete, matching failed tool records identify an inactive turn", async (t) => {
  let status = "completed";
  let hasMore = false;
  const failed = {
    type: "function_call_output",
    turn_id: "turn-test",
    status: "failed",
    error: transportError,
  };
  let items: object[] = [failed];
  let itemReads = 0;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/turns"))
      return Response.json({
        data: [{ id: "turn-test", status }],
        has_more: false,
      });
    assert(url.pathname.endsWith("/items"));
    assert.equal(url.searchParams.get("limit"), "100");
    itemReads++;
    return Response.json({ data: items, has_more: hasMore });
  });
  const api = new AgentsAPI("sk-test-only");
  assert.equal((await api.latestTurn("session-test"))?.inactiveToolTurn, true);
  for (const different of [
    { ...failed, status: "completed", error: null },
    { ...failed, error: "HTTP 500: private provider detail" },
    { ...failed, error: "The managed agent session has no active turn" },
  ]) {
    items = [failed, different];
    assert.equal(
      (await api.latestTurn("session-test"))?.inactiveToolTurn,
      false,
    );
  }
  for (const other of [[], [{ ...failed, turn_id: "older-turn" }]]) {
    items = other;
    assert.equal(
      (await api.latestTurn("session-test"))?.inactiveToolTurn,
      false,
    );
  }
  items = [failed];
  hasMore = true;
  assert.equal((await api.latestTurn("session-test"))?.inactiveToolTurn, false);
  hasMore = false;
  status = "cancelled";
  const before = itemReads;
  assert.equal((await api.latestTurn("session-test"))?.inactiveToolTurn, false);
  assert.equal(itemReads, before);
});

// Billing reads must not repeat trace collection or cancel model work.
test("billing can read final usage without repeating session observation", async () => {
  const api = new AgentsAPI("not-a-real-key");
  let observed = 0;
  api.observe = async () => {
    observed++;
  };
  api.client = api.client.withOptions({
    fetch: async () =>
      Response.json({ id: "session-test", status: "idle", usage: null }),
  });
  assert.equal((await api.retrieve("session-test", false)).id, "session-test");
  assert.equal(observed, 0);
  await api.retrieve("session-test");
  assert.equal(observed, 1);
});
