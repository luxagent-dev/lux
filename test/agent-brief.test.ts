import assert from "node:assert/strict";
import { test } from "node:test";
import { agentDraftSchema, agentSchema, type Agent } from "../src/domain.ts";
import { formVersion, parseFormSave } from "../src/agent-settings.ts";

// Failure cases: a maximum legacy pair is truncated on merge, API creation and
// setup disagree, repeated migration exceeds the bound, or editing a Discord
// prefix silently discards the rest of a migrated assignment.
test("one brief preserves the capacity of both legacy instruction fields", () => {
  const legacy = {
    projectId: "project",
    task: "t".repeat(12000),
    systemPrompt: "i".repeat(12000),
  };
  assert(agentSchema.safeParse(legacy).success);
  const task = `${legacy.task}\n\n${legacy.systemPrompt}`;
  assert(agentSchema.safeParse({ projectId: "project", task }).success);
  assert(agentDraftSchema.safeParse({ task }).success);
  assert(
    !agentSchema.safeParse({ projectId: "project", task: task + "x" }).success,
  );
  assert(
    !agentSchema.safeParse({ projectId: "project", task, systemPrompt: "x" })
      .success,
  );
  assert(!agentDraftSchema.safeParse({ task, systemPrompt: "x" }).success);
});

test("Discord edits retain the portion of a long brief outside the modal", () => {
  const agent = {
    ...agentSchema.parse({ projectId: "project" }),
    id: "agent",
    createdAt: "2026-11-30",
    task: "t".repeat(12000) + "\n\nKeep this guidance.",
  } as Agent;
  const save = (taskParts: string[]) =>
    parseFormSave(
      JSON.stringify({
        section: "basics",
        version: formVersion(agent, "basics"),
        index: 0,
        values: { taskParts },
      }),
      agent,
    );
  assert.equal(
    save(["t".repeat(4000), "t".repeat(4000), "t".repeat(4000)]).task,
    agent.task,
  );
  const parts = ["Updated assignment.", "t".repeat(4000), "t".repeat(4000)];
  assert.equal(save(parts).task, parts.join("\n") + agent.task.slice(12000));
});
