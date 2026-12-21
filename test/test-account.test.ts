// A project says whether its test account is dedicated to Lux. Agents on a
// dedicated account keep and reuse what they create; on a shared account, the
// default, they clean up. Real local server, API and run snapshot; no model.
// Failures: the API rejects or drops the setting; an unrelated edit resets it;
// a project saved before the setting gets the keep rule; a dedicated project
// still tells the agent to clean up; a shared project loses the cleanup rule;
// a dedicated project overrides an agent that requires cleanup; the prompt
// still lets the agent finish after one area; the built-in rules for missing
// claims and account billing are absent.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { nativeTask } from "../src/native-execution.ts";

const KEEP = /dedicated test account/i;
const CLEAN = /clean up what you create/i;

test("the project's test account decides whether agents keep their test data", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-test-account-"));
  const app = await createLux({ directory, worker: false, port: 0 });
  try {
    const state = await (await fetch(app.origin + "/api/state")).json();
    const call = (method: string, path: string, body: unknown) =>
      fetch(app.origin + path, {
        method,
        headers: {
          "content-type": "application/json",
          "x-lux-csrf": state.csrf,
        },
        body: JSON.stringify(body),
      });
    const created = await call("POST", "/api/projects", {
      origin: "https://shop.example.test",
      testAccount: "dedicated",
    });
    assert(created.ok, await created.text());
    const dedicated = app.store
      .list("project")
      .find((p) => p.origin === "https://shop.example.test")!;
    assert.equal(dedicated.testAccount, "dedicated");
    const edited = await call("PATCH", `/api/projects/${dedicated.id}`, {
      notes: "Checkout is the main flow.",
    });
    assert(edited.ok, await edited.text());
    assert.equal(
      app.store.get("project", dedicated.id).testAccount,
      "dedicated",
    );
    const rejected = await call("PATCH", `/api/projects/${dedicated.id}`, {
      testAccount: "mine",
    });
    assert.equal(rejected.status, 400);

    // A project saved before this setting existed has no value at all.
    const { testAccount: _, ...legacy } = projectSchema.parse({
      origin: "https://legacy.example.test",
    });
    const shared = app.store.insert("project", legacy);

    const prompts = async (projectId: string, requireCleanup = false) => {
      const agent = app.store.insert(
        "agent",
        agentSchema.parse({ projectId, task: "Find any bug.", requireCleanup }),
      );
      const run = await app.runner.startRun(agent.id);
      // One run per scope at a time: end this one before the next prompt.
      app.store.update("run", run.id, { state: "completed" });
      return [app.runner.instructions(run), nativeTask(run)];
    };
    for (const prompt of await prompts(dedicated.id)) {
      assert.match(prompt, KEEP);
      assert.doesNotMatch(prompt, CLEAN);
      assert.doesNotMatch(prompt, /disposable/i);
    }
    for (const prompt of await prompts(shared.id)) {
      assert.match(prompt, CLEAN);
      assert.doesNotMatch(prompt, KEEP);
    }
    for (const prompt of await prompts(dedicated.id, true)) {
      assert.match(prompt, CLEAN);
      assert.doesNotMatch(prompt, KEEP);
    }

    const [instructions] = await prompts(shared.id);
    assert.doesNotMatch(instructions!, /When no useful testing remains/);
    assert.match(instructions!, /Covering one area is not a reason to finish/);
    assert.match(instructions!, /look for other routes to it/);
    assert.match(instructions!, /billing, plan, payment methods/);
  } finally {
    await app.close();
  }
});
