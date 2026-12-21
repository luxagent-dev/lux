import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentSchema, setupSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";
import { Store } from "./sqlite-store.ts";

test("a URL is enough to save a standard agent with conservative limits", async () => {
  const input = setupSchema.parse({
    project: { origin: "https://example.test" },
  });
  assert.equal(input.agent.name, "Find any bug");
  assert.equal(
    input.agent.task,
    "Find a bug that matters to customers. Start with the most-used flows.",
  );
  assert.equal(input.agent.maxCostCents, 250);
  assert.equal(input.agent.maxMinutes, 120);
  assert.equal(input.agent.mode, "coverage");
  assert.equal(input.agent.maxFindings, 10);
  assert.equal(input.agent.intervalMinutes, 0);
  const directory = await mkdtemp(join(tmpdir(), "lux-default-start-"));
  const store = new Store(directory);
  try {
    const project = store.insert("project", input.project);
    const agent = store.insert("agent", {
      ...input.agent,
      projectId: project.id,
    });
    const started = Date.now();
    const run = await new Runner(store).startRun(agent.id);
    assert(run.deadline >= started + 7_200_000);
    assert(run.deadline <= Date.now() + 7_200_000);
    assert(!agentSchema.safeParse({ ...agent, maxMinutes: 1441 }).success);
    assert(!agentSchema.safeParse({ ...agent, task: " " }).success);
  } finally {
    store.close();
    await rm(directory, { recursive: true });
  }
});
