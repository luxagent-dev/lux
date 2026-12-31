// Failures: a Claude run signs in to each tool connection and uploads each of
// its files one after another; a connection gets another's token; a file is
// mounted at the wrong path; a refused step starts cleanup while another is
// still creating something, so that is never deleted.
import test from "node:test";
import assert from "node:assert/strict";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const SERVERS = ["logs", "tickets", "wiki", "metrics"];
const connections = SERVERS.map((name) => ({
  name,
  url: `https://${name}.example.com/mcp`,
  tools: ["read"],
  readOnlyTools: [],
  apiToken: `${name} token`,
}));

async function start(
  t: import("node:test").TestContext,
  refuse?: "credential" | "file",
) {
  const open = { credential: 0, file: 0 };
  const most = { credential: 0, file: 0 };
  const tokens: Record<string, string> = {};
  const files = new Map<string, string>();
  const deleted: string[] = [];
  const remembered: { kind: string; id: string }[] = [];
  let session: any,
    left = -1;
  const count = async (
    kind: "credential" | "file",
    refused: boolean,
    work: () => unknown,
  ) => {
    most[kind] = Math.max(most[kind], ++open[kind]);
    await pause(refused ? 5 : 40);
    open[kind]--;
    if (refused)
      return Response.json(
        {
          type: "error",
          error: { type: "invalid_request_error", message: "No" },
        },
        { status: 400 },
      );
    return Response.json(work());
  };
  let asked = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "DELETE" || path.endsWith("/archive")) {
        deleted.push(path);
        return Response.json({ id: path.split("/")[3] });
      }
      if (path === "/v1/environments") return Response.json({ id: "env_1" });
      if (path === "/v1/vaults")
        return Response.json({ id: "vault_1", metadata: {} });
      if (path === "/v1/vaults/vault_1/credentials") {
        const { auth } = await request.json();
        return count("credential", refuse === "credential" && !asked++, () => {
          tokens[auth.mcp_server_url] = auth.token;
          return { id: "cred" };
        });
      }
      if (path === "/v1/agents") return Response.json({ id: "agent_1" });
      if (path === "/v1/files") {
        const file = (await request.formData()).get("file") as File;
        return count("file", refuse === "file" && !asked++, () => {
          const id = `file_${file.name.includes("config") ? "config" : "bootstrap"}`;
          files.set(id, file.name);
          return { id };
        });
      }
      assert.equal(path, "/v1/sessions");
      session = await request.json();
      return Response.json({
        id: "sesn_1",
        agent: {
          id: "agent_1",
          model: { id: "claude-sonnet-5-5" },
          system: null,
        },
        environment_id: "env_1",
        status: "running",
        created_at: "2026-12-01T00:00:00Z",
        metadata: {},
        usage: { input_tokens: 0, output_tokens: 0, active_seconds: 0 },
      });
    },
  );
  const api = new AnthropicAgentsAPI("test-key");
  api.resources = {
    remember: async (kind, id) => {
      remembered.push({ kind, id });
    },
    pending: async () => {
      left = open.credential + open.file;
      return [...remembered];
    },
    closed: async () => {},
  };
  const error = await api
    .createVanilla(
      "Test checkout.",
      "run-test",
      "attempt-test",
      undefined,
      "claude-sonnet-5-5",
      undefined,
      {
        credentials: {},
        connectionTokens: new Map(
          connections.map((item) => [
            item,
            {
              name: item.apiToken,
              hosts: [`${item.name}.example.com`],
              value: `token-${item.name}`,
            },
          ]),
        ),
        mcps: connections,
        mcpTools: SERVERS.map((name) => `${name}/read`),
        browser: {
          origin: "https://lux.test",
          runId: "run-test",
          token: "private-browser-token",
        },
      },
    )
    .then(() => undefined)
    .catch((error: Error) => error);
  t.mock.restoreAll();
  return { most, tokens, files, session, remembered, deleted, left, error };
}

test("a Claude run prepares its connections and files together", async (t) => {
  const fine = await start(t);
  assert.equal(fine.error, undefined);
  assert.deepEqual(fine.most, { credential: SERVERS.length, file: 2 });
  assert.deepEqual(
    fine.tokens,
    Object.fromEntries(
      SERVERS.map((name) => [
        `https://${name}.example.com/mcp`,
        `token-${name}`,
      ]),
    ),
  );
  assert.deepEqual(fine.session.resources, [
    {
      type: "file",
      file_id: "file_config",
      mount_path: "/mnt/session/uploads/lux-config.json",
    },
    {
      type: "file",
      file_id: "file_bootstrap",
      mount_path: "/mnt/session/uploads/lux-bootstrap.cjs",
    },
  ]);
  assert.equal(fine.session.metadata.lux_uploads, "file_config,file_bootstrap");
  assert.deepEqual(fine.session.vault_ids, ["vault_1"]);

  // Everything that was created is known before the cleanup deletes it.
  const credential = await start(t, "credential");
  assert(credential.error);
  assert.equal(credential.left, 0);
  assert.equal(Object.keys(credential.tokens).length, SERVERS.length - 1);
  const file = await start(t, "file");
  assert(file.error);
  assert.equal(file.left, 0);
  assert.equal(file.session, undefined);
  assert.equal(file.files.size, 1);
  for (const id of file.files.keys())
    assert(file.deleted.includes(`/v1/files/${id}`));
});
