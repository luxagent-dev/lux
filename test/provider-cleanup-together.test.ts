// Failures: ending a Google or Claude session removes what it used one item at a
// time; more than eight items are removed at once; an item that is already gone
// stops the cleanup; another error is hidden, stops the other items, or marks an
// item as removed; a failed cleanup can't be repeated; an active Google
// interaction is deleted before it is canceled; the sandbox goes before the
// session's interactions; a kind that Lux doesn't know is ignored.
import test from "node:test";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";
import {
  GoogleAgentsAPI,
  memoryGoogleJournal,
} from "../src/google-provider.ts";

type Resource = { kind: string; id: string };

// Answers each request after a pause, and counts how many wait together.
function provider(
  t: TestContext,
  answer: (method: string, path: string) => Response | undefined = () =>
    undefined,
) {
  const calls: string[] = [];
  let open = 0;
  const seen = { calls, most: 0 };
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname.replace(/^\/v1(beta)?/, "");
      calls.push(`${request.method} ${path}`);
      seen.most = Math.max(seen.most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 20));
      open--;
      return answer(request.method, path) ?? Response.json({ id: "removed" });
    },
  );
  return seen;
}
function tracked(items: Resource[]) {
  const closed: string[] = [];
  return {
    closed,
    resources: {
      remember: async () => assert.fail("Unexpected resource"),
      pending: async () => items.filter((item) => !closed.includes(item.id)),
      closed: async (id: string) => {
        closed.push(id);
      },
    } as never,
  };
}
const many = (kind: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({
    kind,
    id: `${kind}-${index}`,
  }));
const error = (status: number) =>
  Response.json({ error: { type: "error", message: "No" } }, { status });
const ids = (items: Resource[]) => items.map((item) => item.id).sort();

test("Claude resources are removed together", async (t) => {
  const items = [
    ...many("file", 9),
    ...many("agent", 1),
    ...many("vault", 1),
    ...many("environment", 1),
  ];
  let broken = "/files/file-3";
  const seen = provider(t, (_, path) =>
    path === "/files/file-1"
      ? error(404)
      : path === broken
        ? error(400)
        : undefined,
  );
  const api = new AnthropicAgentsAPI("test-key");
  const { closed, resources } = tracked(items);
  api.resources = resources;
  await assert.rejects(api.cleanupAttempt(), { status: 400 });
  assert(!closed.includes("file-3"));
  assert(closed.includes("file-1"));
  assert(closed.length >= 7, `${closed.length} removed beside the failure`);
  broken = "";
  await api.cleanupAttempt();
  assert.deepEqual([...closed].sort(), ids(items));
  assert.equal(seen.most, 8);
  for (const call of [
    "DELETE /files/file-0",
    "POST /agents/agent-0/archive",
    "DELETE /vaults/vault-0",
    "DELETE /environments/environment-0",
  ])
    assert(seen.calls.includes(call), call);
  const unknown = tracked([{ kind: "planet", id: "p" }]);
  api.resources = unknown.resources;
  await assert.rejects(api.cleanupAttempt(), /Unknown Anthropic resource/);
  assert.deepEqual(unknown.closed, []);
});

test("Google resources are removed together", async (t) => {
  const items = [
    ...many("environment", 1),
    ...many("interaction", 9),
    ...many("credential", 2),
  ];
  let broken = "/credentials/credential-1";
  const seen = provider(t, (method, path) => {
    if (path === "/interactions/interaction-1") return error(404);
    if (method === "DELETE") return path === broken ? error(400) : undefined;
    return Response.json({
      id: path.split("/")[2],
      status: path === "/interactions/interaction-2" ? "queued" : "completed",
    });
  });
  const api = new GoogleAgentsAPI("test-key", memoryGoogleJournal());
  const { closed, resources } = tracked(items);
  api.resources = resources;
  await assert.rejects(api.cleanupAttempt(), { status: 400 });
  assert(!closed.includes("credential-1"));
  broken = "";
  await api.cleanupAttempt();
  assert.deepEqual([...closed].sort(), ids(items));
  assert.equal(seen.most, 8);
  const canceled = seen.calls.filter((call) => call.endsWith("/cancel"));
  assert.deepEqual(canceled, ["POST /interactions/interaction-2/cancel"]);
  assert(
    seen.calls.indexOf(canceled[0]!) <
      seen.calls.indexOf("DELETE /interactions/interaction-2"),
  );
  const sandbox = seen.calls.indexOf("DELETE /environments/environment-0");
  assert(
    seen.calls.slice(sandbox).every((call) => !call.includes("/interactions/")),
    "The sandbox was removed while its interactions could still run",
  );
  const unknown = tracked([{ kind: "planet", id: "p" }]);
  api.resources = unknown.resources;
  await assert.rejects(api.cleanupAttempt(), /Unknown Google resource/);
});

test("ending a Google session removes its interactions together", async (t) => {
  const journal = memoryGoogleJournal();
  const turns = Array.from({ length: 10 }, (_, index) => ({
    id: `turn-${index}`,
    status: "completed",
  }));
  const session = (phase: string) =>
    journal.save({
      id: "luxg_session",
      revision: 0,
      kind: "session",
      metadata: {},
      phase,
      environment: "env",
      turns,
      queued: [],
    } as never);
  await session("closing");
  let broken = "/interactions/turn-4";
  const seen = provider(t, (_, path) =>
    path === "/interactions/turn-1"
      ? error(404)
      : path === broken
        ? error(400)
        : undefined,
  );
  const api = new GoogleAgentsAPI("test-key", journal);
  const { closed, resources } = tracked([]);
  api.resources = resources;
  await assert.rejects(api.delete("luxg_session"), { status: 400 });
  assert(!closed.includes("turn-4"));
  assert(!seen.calls.includes("DELETE /environments/env"));
  assert.equal((await journal.get("luxg_session"))!.phase, "closing");
  broken = "";
  seen.calls.length = 0;
  await api.delete("luxg_session");
  assert.equal(seen.most, 8);
  assert.equal(seen.calls.at(-1), "DELETE /environments/env");
  assert.equal(seen.calls.length, 11);
  assert.equal((await journal.get("luxg_session"))!.phase, "closed");
  assert(turns.every((turn) => closed.includes(turn.id)));
  assert(closed.includes("env"));

  const vault = await api.vaultCreate({ name: "one", metadata: {} });
  const saved = (await journal.get(vault.id))!;
  saved.credentials = many("credential", 5);
  await journal.save(saved);
  seen.calls.length = 0;
  seen.most = 0;
  await api.vaultDelete(vault.id);
  assert.equal(seen.calls.length, 5);
  assert.equal(seen.most, 5);
  assert.equal((await journal.get(vault.id))!.closed, true);
});
