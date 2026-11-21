// Failure cases: late results undo pause/stop, cleanup restarts testing, ended
// runs restart without a new allocation, or valid cleanup/continuation is lost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { canTransitionRun } from "../src/run-transitions.ts";
import type { Run, RunState } from "../src/domain.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

test("run transitions preserve control requests and explicit continuation", () => {
  const states: RunState[] = [
    "queued",
    "running",
    "verifying",
    "pausing",
    "paused",
    "stopping",
    "cleaning",
    "completed",
    "stopped",
    "blocked",
    "failed",
  ];
  const allowed: Partial<Record<RunState, RunState[]>> = {
    pausing: ["pausing", "paused", "stopping", "cleaning", "blocked"],
    stopping: ["stopping", "cleaning", "stopped", "blocked"],
    cleaning: ["cleaning", "completed", "stopped", "blocked"],
    completed: ["completed"],
    stopped: ["stopped"],
    failed: ["failed"],
  };
  for (const [state, permitted] of Object.entries(allowed)) {
    for (const next of states) {
      assert.equal(
        canTransitionRun({ state: state as RunState }, next),
        permitted.includes(next),
        `${state} -> ${next}`,
      );
    }
  }
  const continuation = { number: 1 } as Run["continuation"];
  assert(canTransitionRun({ state: "stopped" }, "queued", continuation));
  assert(
    !canTransitionRun(
      { state: "stopped", continuation },
      "queued",
      continuation,
    ),
  );
  assert(!canTransitionRun({ state: "stopped" }, "running", continuation));
  assert(canTransitionRun({ state: "paused" }, "running"));
  assert(canTransitionRun({ state: "blocked" }, "queued"));
});

test("late provider attachment retains cleanup identity without reviving a stopped run", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-run-transition-"));
  const store = new Store(directory);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin: "https://example.test" }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, task: "Test login" }),
    );
    const runner = new Runner(store);
    const run = await runner.startRun(agent.id);
    await runner.control(run.id, "stop");
    const attached = store.update("run", run.id, {
      state: "running",
      sessionId: "late-session",
      sessionCreating: false,
    });
    assert.equal(attached.state, "stopping");
    assert.equal(attached.sessionId, "late-session");
    assert.equal(attached.sessionCreating, false);
    store.update("run", run.id, { state: "cleaning" });
    assert.equal(
      store.update("run", run.id, { state: "running" }).state,
      "cleaning",
    );
    store.update("run", run.id, { state: "stopped" });
    assert.equal(
      store.update("run", run.id, { state: "running" }).state,
      "stopped",
    );
    await writeFile(
      join(tmpdir(), "lux-run-transition-result.json"),
      JSON.stringify({
        passed: true,
        runId: run.id,
        state: store.get("run", run.id).state,
        sessionId: attached.sessionId,
      }) + "\n",
    );
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
