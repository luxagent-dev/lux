// Failures: a Claude run creates its environment, agent, connections and files
// one after another; the session starts before all of them exist, or with the
// wrong one; after a refusal something is still being created, so the cleanup
// misses it.
import test from "node:test";
import assert from "node:assert/strict";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";

type Refused = "environments" | "agents" | "vaults" | "files";

async function start(
  t: import("node:test").TestContext,
  worker: boolean,
  refuse?: Refused,
) {
  let open = 0,
    most = 0,
    left = -1;
  const created: string[] = [],
    removed: string[] = [],
    remembered: { kind: string; id: string }[] = [];
  const sessions: { open: number; body: any }[] = [];
  let files = 0;
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      // The client checks once what this fetch can do.
      if (request.url.startsWith("data:")) return new Response("");
      const path = new URL(request.url).pathname;
      if (request.method === "DELETE" || path.endsWith("/archive")) {
        removed.push(path.split("/")[3]!);
        return Response.json({ id: path.split("/")[3] });
      }
      if (path === "/v1/sessions") {
        sessions.push({ open, body: await request.json() });
        return Response.json({
          id: "sesn_1",
          agent: {
            id: "agents_1",
            model: { id: "claude-sonnet-5-5" },
            system: null,
          },
          environment_id: "environments_1",
          status: "running",
          created_at: "2026-12-01T00:00:00Z",
          metadata: {},
          usage: { input_tokens: 0, output_tokens: 0, active_seconds: 0 },
        });
      }
      if (path.endsWith("/events")) return Response.json({ data: [] });
      const kind = path.split("/").at(-1)!;
      const id = `${kind}_${kind === "files" ? ++files : 1}`;
      most = Math.max(most, ++open);
      await pause(kind === refuse ? 5 : 40);
      open--;
      if (kind === refuse)
        return Response.json(
          {
            type: "error",
            error: { type: "invalid_request_error", message: "No" },
          },
          { status: 400 },
        );
      created.push(id);
      return Response.json({ id, metadata: {} });
    },
  );
  const api = new AnthropicAgentsAPI("test-key");
  api.resources = {
    remember: async (kind, id) => {
      remembered.push({ kind, id });
    },
    pending: async () => {
      left = open;
      return [...remembered];
    },
    closed: async () => {},
  };
  const connection = {
    name: "logs",
    url: "https://logs.example.com/mcp",
    tools: ["read"],
    readOnlyTools: [],
    apiToken: "logs token",
  };
  const starting = worker
    ? api.create("Test.", [], "Begin.", "run-test", "attempt-test")
    : api.createVanilla(
        "Test checkout.",
        "run-test",
        "attempt-test",
        undefined,
        "claude-sonnet-5-5",
        undefined,
        {
          credentials: {},
          connectionTokens: new Map([
            [
              connection,
              {
                name: connection.apiToken,
                hosts: ["logs.example.com"],
                value: "token-logs",
              },
            ],
          ]),
          mcps: [connection],
          mcpTools: ["logs/read"],
          browser: {
            origin: "https://lux.test",
            runId: "run-test",
            token: "private-browser-token",
          },
        },
      );
  const error = await starting
    .then(() => undefined)
    .catch((error: Error) => error);
  const after = created.length;
  await pause(80);
  t.mock.restoreAll();
  assert.equal(created.length, after, "nothing is created after the end");
  return { error, most, left, created, removed, remembered, sessions };
}

test("a Claude run creates what it needs together", async (t) => {
  const fine = await start(t, false);
  assert.equal(fine.error, undefined, String(fine.error));
  assert.equal(fine.most, 5);
  assert.equal(fine.sessions.length, 1);
  const [{ body, open }] = fine.sessions as [{ body: any; open: number }];
  assert.equal(open, 0);
  assert.equal(body.agent.id ?? body.agent, "agents_1");
  assert.equal(body.environment_id, "environments_1");
  assert.deepEqual(body.vault_ids, ["vaults_1"]);
  assert.equal(body.resources.length, 2);
  assert(fine.created.includes("credentials_1"));

  for (const refuse of ["environments", "agents", "vaults", "files"] as const) {
    const failed = await start(t, false, refuse);
    assert(failed.error, refuse);
    assert.equal(failed.sessions.length, 0, refuse);
    assert.equal(failed.left, 0, refuse);
    for (const id of failed.created.filter((id) => id !== "credentials_1"))
      assert(failed.removed.includes(id), `${refuse}: ${id} is not removed`);
  }

  const worker = await start(t, true);
  assert.equal(worker.error, undefined, String(worker.error));
  assert.equal(worker.most, 2);
  assert.equal(worker.sessions[0]!.open, 0);
  assert.equal(worker.sessions[0]!.body.agent, "agents_1");
  assert.equal(worker.sessions[0]!.body.environment_id, "environments_1");
  for (const refuse of ["environments", "agents"] as const) {
    const failed = await start(t, true, refuse);
    assert(failed.error, refuse);
    assert.equal(failed.sessions.length, 0);
    // The cleanup later deletes what was written down.
    assert.deepEqual(
      failed.remembered.map(({ id }) => id),
      failed.created,
      refuse,
    );
    assert.equal(failed.created.length, 1);
  }
});
