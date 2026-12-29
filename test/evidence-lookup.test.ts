// Failures: the worker lists all of a run's evidence to read a record that it
// names; evidence of another run, a model step or a missing record is accepted;
// a wrong reference no longer names itself and the recent evidence; an older
// "evidence:" reference stops working; order or repeats change; a lost
// connection looks like missing evidence.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import { agentSchema, projectSchema, UserError } from "../src/domain.ts";
import type { Evidence } from "../src/domain.ts";

test("the worker reads the evidence that it names, not all of the run's", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lux-evidence-lookup-"));
  const store = new Store(directory);
  const runner = new Runner(store, new AgentsAPI());
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin: "https://shop.test" }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "completed" });
    const other = await runner.startRun(agent.id);
    const save = (runId: string, body: string, data: Partial<Evidence> = {}) =>
      store.insert("evidence", {
        runId,
        kind: "browser",
        phase: "explore",
        contextId: "main",
        action: {},
        observation: { url: "https://shop.test/cart", body },
        ...data,
      });
    const step = (runId: string, source: string) => ({
      traceId: runId.replaceAll("-", ""),
      spanId: randomUUID().replaceAll("-", "").slice(0, 16),
      source,
      type: "evidence" as const,
      name: "Step",
      status: "completed",
      timing: "observed" as const,
    });
    const first = save(run.id, "first");
    const old = randomUUID();
    const renamed = save(run.id, "renamed", {
      trace: step(run.id, `evidence:${old}`),
    });
    const model = save(run.id, "model step", {
      kind: "trace",
      trace: step(run.id, "message:1"),
    });
    const second = save(run.id, "second");
    const foreign = save(other.id, "foreign");

    const lists = t.mock.method(store, "forRun");
    const read = async (...ids: string[]) =>
      (await runner.evidenceFor(run, ids)).map((e) => e.observation.body);
    assert.deepEqual(await read(second.id, first.id, second.id), [
      "second",
      "first",
      "second",
    ]);
    assert.deepEqual(await read(), []);
    assert.equal(lists.mock.callCount(), 0);

    assert.deepEqual(await read(old, first.id), ["renamed", "first"]);
    assert.deepEqual(await read(renamed.id), ["renamed"]);
    await assert.rejects(read(model.id), /Model trace text/);
    for (const id of [randomUUID(), foreign.id])
      await assert.rejects(read(first.id, id), (error: Error) => {
        assert.match(error.message, new RegExp(`${id} is not saved in this`));
        assert(error.message.includes(second.id));
        return true;
      });

    const lost = new UserError("Control request failed.", 503);
    t.mock.method(store, "get", () => {
      throw lost;
    });
    await assert.rejects(read(first.id), lost);
  } finally {
    t.mock.restoreAll();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
