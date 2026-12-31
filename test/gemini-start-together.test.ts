// Failures: a Gemini run saves its connections, browser credential and files one
// after another, and waits for the browser first; a connection gets another's
// credential or changes place; the model starts before everything is ready; after
// a refusal something is still being created, or was never written down for the
// cleanup.
import test from "node:test";
import assert from "node:assert/strict";
import { Sandbox } from "@vercel/sandbox";
import {
  GoogleAgentsAPI,
  memoryGoogleJournal,
} from "../src/google-provider.ts";

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const NAMES = ["logs", "tickets", "wiki"];
const connections = NAMES.map((name) => ({
  name,
  url: `https://${name}.example.com/mcp`,
  tools: ["read"],
  readOnlyTools: [],
  apiToken: `${name} token`,
}));

async function start(
  t: import("node:test").TestContext,
  refuse?: "connection" | "credential" | "upload" | "health",
) {
  const open = { credential: 0, upload: 0, health: 0 };
  const total = () => open.credential + open.upload + open.health;
  let mostConnections = 0,
    mostSetup = 0,
    interaction: any,
    during = -1;
  const saved = new Map<string, string>();
  const written: string[] = [],
    remembered: string[] = [];
  const count = async (kind: keyof typeof open, refused: boolean) => {
    open[kind]++;
    if (interaction === undefined && !browserReady)
      mostConnections = Math.max(mostConnections, open.credential);
    else mostSetup = Math.max(mostSetup, total());
    await pause(refused ? 5 : 40);
    open[kind]--;
  };
  let browserReady = false;
  const sandbox = {
    cwd: "/vercel/sandbox",
    runCommand: async (command: unknown) => ({
      exitCode: 0,
      stdout: async () => (command === "printenv" ? "/usr/bin" : ""),
      stderr: async () => "",
    }),
    writeFiles: async () => {},
    readFileToBuffer: async () => {
      browserReady = true;
      return Buffer.from('{"ready":true}');
    },
    domain: () => "https://browser.vercel.run",
    stop: async () => {},
    delete: async () => {},
  };
  t.mock.method(Sandbox, "create", async () => sandbox as never);
  t.mock.method(Sandbox, "get", async () => sandbox as never);
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname === "browser.vercel.run") {
        await count("health", false);
        return new Response("", { status: refuse === "health" ? 503 : 200 });
      }
      const path = url.pathname.replace("/v1beta", "");
      if (path === "/environments") return Response.json({ id: "env-test" });
      if (path === "/credentials") {
        const body = (await request.json()) as { id: string; token: string };
        const refused =
          (refuse === "connection" && body.token === "token-logs") ||
          (refuse === "credential" && !body.token.startsWith("token-"));
        assert(remembered.includes(body.id), "written down before it exists");
        await count("credential", refused);
        if (refused) return Response.json({}, { status: 400 });
        saved.set(body.id, body.token);
        return Response.json({ id: body.id });
      }
      if (path.includes("/files/mnt/session/uploads/")) {
        await count("upload", refuse === "upload");
        if (refuse === "upload") return Response.json({}, { status: 400 });
        return new Response("", {
          headers: {
            "x-goog-upload-url": `https://generativelanguage.googleapis.com/finish?name=${path.split("/").at(-1)}`,
          },
        });
      }
      if (url.pathname === "/finish") {
        await count("upload", false);
        written.push(url.searchParams.get("name")!);
        return Response.json({});
      }
      assert.equal(path, "/interactions", request.url);
      during = total();
      interaction = await request.json();
      return Response.json({
        id: "int-1",
        created: "2026-11-28T00:00:00Z",
        status: "in_progress",
        steps: [],
        usage: {},
      });
    },
  );
  const api = new GoogleAgentsAPI("test-google-key", memoryGoogleJournal());
  api.resources = {
    remember: async (_kind, id) => {
      remembered.push(id);
    },
    pending: async () => [],
    closed: async () => {},
  };
  const error = await api
    .createVanilla(
      "Test checkout.",
      "run-test",
      "attempt-test",
      undefined,
      "gemini-4-hydrogen",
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
        mcpTools: NAMES.map((name) => `${name}/read`),
        browser: {
          origin: "https://lux.test",
          runId: "run-test",
          token: "private-browser-token",
        },
      },
    )
    .then(() => undefined)
    .catch((error: Error) => error);
  const left = total();
  t.mock.restoreAll();
  return {
    error,
    left,
    during,
    interaction,
    saved,
    written,
    mostConnections,
    mostSetup,
  };
}

test(
  "a Gemini run prepares its connections and files together",
  { timeout: 60000 },
  async (t) => {
    const fine = await start(t);
    assert.equal(fine.error, undefined, String(fine.error));
    assert.equal(fine.mostConnections, NAMES.length);
    // The browser check, its credential and both files.
    assert.equal(fine.mostSetup, 4);
    assert.equal(fine.during, 0);
    assert.deepEqual(fine.written.toSorted(), [
      "lux-bootstrap.cjs",
      "lux-config.json",
    ]);
    const tools = JSON.parse(JSON.stringify(fine.interaction)).tools as {
      type: string;
      url?: string;
      credential?: string;
    }[];
    const servers = tools.filter(({ type }) => type === "mcp_server");
    assert.deepEqual(
      servers.map(({ url }) => url),
      [...connections.map(({ url }) => url), "https://browser.vercel.run/mcp"],
    );
    assert.deepEqual(
      servers.slice(0, 3).map(({ credential }) => fine.saved.get(credential!)),
      NAMES.map((name) => `token-${name}`),
    );
    assert(fine.saved.has(servers[3]!.credential!));

    for (const refuse of ["connection", "credential", "upload"] as const) {
      const failed = await start(t, refuse);
      assert(failed.error, refuse);
      assert.equal(failed.interaction, undefined, refuse);
      assert.equal(failed.left, 0, `${refuse}: work goes on after the end`);
    }
  },
);
