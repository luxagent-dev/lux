// Saving evidence takes a trip to Lux's server. The store here takes a second.
//
// Failures: a page waits for its own evidence before it can load its files; an
// action returns before the evidence of its page load is saved; evidence that
// can't be saved goes missing without a word; a run closes before it is saved.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/sqlite-store.ts";
import { Executor } from "../src/executor.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const SAVE_MS = 1000;

test("a page loads while Lux saves its evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-page-evidence-"));
  const store = new Store(directory);
  const seen: Record<string, number> = {};
  const server = createServer((request, response) => {
    seen[request.url!] = Date.now();
    const script = request.url!.endsWith(".js");
    response.writeHead(200, {
      "content-type": script ? "text/javascript" : "text/html",
    });
    response.end(
      script
        ? 'document.querySelector("h1").textContent = "Ready";'
        : '<html><body><h1>Loading</h1><script src="/page.js"></script></body></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const project = store.insert(
    "project",
    projectSchema.parse({ origin, allowLocal: true }),
  );
  const agent = store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id, maxCostCents: 25 }),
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
  const save = store.insert.bind(store) as (...args: unknown[]) => unknown;
  let fail = false;
  Object.assign(store, {
    insert: async (kind: string, data: { kind?: string }) => {
      if (kind === "evidence" && data.kind === "browser_network") {
        await new Promise((resolve) => setTimeout(resolve, SAVE_MS));
        if (fail) throw new Error("Evidence storage is unavailable.");
      }
      return save(kind, data);
    },
  });
  const executor = new Executor(store);
  const saved = () =>
    store
      .forRun("evidence", run.id)
      .filter((item) => item.kind === "browser_network").length;
  const visit = () =>
    executor.browserAction(run, {
      identity: "visitor",
      action: "navigate",
      url: `${origin}/`,
    });
  try {
    const { observation } = await visit();
    assert.match(String(observation.body), /Ready/);
    const waited = seen["/page.js"]! - seen["/"]!;
    assert(waited < SAVE_MS, `The page waited ${waited} ms for its script.`);
    assert.equal(saved(), 1);

    fail = true;
    const unsaved = await visit();
    assert.match(
      JSON.stringify(unsaved.observation.blocked),
      /Evidence storage is unavailable/,
    );
    fail = false;

    const { page } = await executor.page(run, "visitor");
    await page.goto(`${origin}/`);
    await executor.closeRun(run.id);
    assert.equal(saved(), 2);
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/page-evidence.json",
      JSON.stringify({
        command: "node --test test/page-evidence.test.ts",
        saveMs: SAVE_MS,
        scriptRequestedAfterMs: waited,
      }) + "\n",
    );
  } finally {
    await executor.close();
    store.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
