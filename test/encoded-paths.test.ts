// A real local site through Lux's own request path.
//
// Failures: an address the product documents, with a slash inside one part of
// the path, is refused although the agent may use the whole site; an agent
// limited to some paths leaves them with an encoded slash, dot or backslash; an
// encoded slash hides a write, such as starting a Lux run, from a path check;
// the server receives a different path from the one the agent asked for.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/sqlite-store.ts";
import { Executor } from "../src/executor.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

test("agents with the whole site can read encoded paths, and no others can", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-encoded-paths-"));
  const store = new Store(directory);
  const received: string[] = [];
  const server = createServer((request, response) => {
    received.push(`${request.method} ${request.url}`);
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const project = store.insert(
    "project",
    projectSchema.parse({ origin, allowLocal: true }),
  );
  const executor = new Executor(store);
  const all = ["GET", "HEAD", "POST", "DELETE"] as const;
  const request = async (
    rules: { path: string; methods: readonly string[] }[],
    method: string,
    path: string,
  ) => {
    const agent = store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, maxCostCents: 25, rules }),
    );
    const run = store.insert("run", {
      agentId: agent.id,
      snapshot: { project, agent },
      state: "running",
      phase: "explore",
      deadline: Date.now() + 60000,
      actions: 0,
      verifierSessionIds: [],
    });
    return executor.http(run, { url: path, method, identity: "customer" });
  };
  const allowed: string[] = [];
  const refused: string[] = [];
  try {
    const site = [{ path: "/*", methods: all }];
    for (const path of [
      "/models/deepseek-ai%2FDeepSeek-R1",
      "/models/deepseek-ai%2fDeepSeek-R1",
      "/files/a%5Cb",
    ]) {
      const seen = await request(site, "GET", path);
      assert.equal(seen.observation.status, 200);
      assert.equal(received.at(-1), `GET ${path}`, "The path is unchanged");
      allowed.push(`GET ${path}`);
    }
    const sent = received.length;
    for (const [rules, method, path] of [
      [site, "POST", "/api/agents/one%2Fruns"],
      [site, "DELETE", "/models/a%2Fb"],
      [[{ path: "/docs/*", methods: all }], "GET", "/docs/..%2Fadmin"],
      [[{ path: "/docs/*", methods: all }], "GET", "/docs/a%5C..%5Cadmin"],
      [[{ path: "/docs/{page}", methods: all }], "GET", "/docs/a%2Fadmin"],
      // Reads are limited to /docs; only writes cover the whole site.
      [
        [
          { path: "/docs/*", methods: ["GET"] },
          { path: "/*", methods: ["POST"] },
        ],
        "GET",
        "/docs/..%2Fadmin",
      ],
    ] as const) {
      await assert.rejects(
        () => request([...rules], method, path),
        /Outside scope/,
        `${method} ${path}`,
      );
      refused.push(`${method} ${path}`);
    }
    assert.equal(received.length, sent, "Refused requests are never sent");
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/encoded-paths.json",
      JSON.stringify(
        { command: "node --test test/encoded-paths.test.ts", allowed, refused },
        null,
        2,
      ) + "\n",
    );
  } finally {
    await executor.close();
    store.close();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(directory, { recursive: true, force: true });
  }
});
