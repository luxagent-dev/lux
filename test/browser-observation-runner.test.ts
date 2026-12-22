// Exercise the standard worker tool loop with a real browser and local storage.
// Provider delivery is synthetic; no model requests or paid resources are used.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import type { PendingAction, ToolResult } from "../src/provider.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

class RecordingAPI extends AgentsAPI {
  deliveries: ToolResult[] = [];
  override async result(
    _sessionId: string,
    _action: PendingAction,
    result: ToolResult,
  ) {
    this.deliveries.push(result);
  }
}

test("worker delivery preserves errors, complete reads and repeated tool results", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-observation-runner-"));
  const store = new Store(directory);
  const api = new RecordingAPI();
  const runner = new Runner(store, api);
  const target = createServer((_req, res) =>
    res
      .writeHead(200, { "content-type": "text/html" })
      .end(
        '<h1>Fixture</h1><input id="field"><button id="save" onclick="document.querySelector(\'h1\').textContent=\'Unexpected error\'">Save</button>',
      ),
  );
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  const address = target.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin, allowLocal: true }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id }),
    );
    const queued = await runner.startRun(agent.id);
    const run = store.update("run", queued.id, {
      state: "running",
      sessionId: "offline-session",
      explorerSessionId: "offline-session",
    });
    const invoke = async (
      arguments_: Record<string, unknown>,
      name = "browser",
    ) => {
      const action: PendingAction = {
        type: "function_call",
        name,
        arguments: arguments_,
        turn_id: "offline-turn",
        call_id: randomUUID(),
      };
      await runner.execute(run, action);
      const result = api.deliveries.at(-1)!;
      assert(result.success, JSON.stringify(result));
      return { action, result, data: JSON.parse(result.output) };
    };
    const first = await invoke({ action: "navigate", url: origin });
    const next = await invoke({ action: "press", key: "End" });
    assert.deepEqual(next.data.observation.unchanged, {
      body: first.data.id,
      controls: first.data.id,
    });
    assert.equal(next.data.observation.body, undefined);
    assert(store.get("evidence", next.data.id).observation.body);
    const actions = store.get("run", run.id).actions;
    await runner.execute(run, next.action);
    assert.deepEqual(api.deliveries.at(-1), next.result);
    assert.equal(store.get("run", run.id).actions, actions);
    const full = await invoke({ evidenceId: next.data.id }, "read_evidence");
    assert(Array.isArray(full.data.evidence.observation.controls));
    const error = await invoke({ action: "click", selector: "#save" });
    assert.match(error.data.observation.body, /Unexpected error/);
    const repeated = await invoke({ action: "inspect" });
    assert.deepEqual(repeated.data.observation.unchanged, {
      body: error.data.id,
      controls: error.data.id,
    });
    assert.match(repeated.data.observation.note, /Inspect again/);
    const inspect = await invoke({ action: "inspect" });
    assert(inspect.data.observation.controls);
    assert.match(inspect.data.observation.body, /Unexpected error/);
    assert.equal(inspect.data.observation.unchanged, undefined);
    Object.assign(
      run,
      store.update("run", run.id, {
        sessionId: "replacement-session",
        explorerSessionId: "replacement-session",
      }),
    );
    const replacement = await invoke({ action: "press", key: "End" });
    assert.match(replacement.data.observation.body, /Unexpected error/);
    assert(replacement.data.observation.controls);
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/browser-observation-worker.json",
      JSON.stringify(
        {
          command:
            "node --import ./test/offline-openai.ts --test test/browser-observation-runner.test.ts",
          modelCalls: 0,
          deliveredOutputs: api.deliveries.length,
          unchangedReference: next.data.observation.unchanged,
          duplicateActionReplayed: true,
          completeEvidenceReadable: true,
          changedErrorVisible: true,
        },
        null,
        2,
      ) + "\n",
    );
  } finally {
    await runner.close();
    store.close();
    target.closeAllConnections();
    await new Promise<void>((r) => target.close(() => r()));
    await rm(directory, { recursive: true, force: true });
  }
});
