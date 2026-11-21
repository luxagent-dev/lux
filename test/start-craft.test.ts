// Failures: selecting a saved agent adds another approval, a delivery retry
// restores a consumed preview, a budget is presented as a forecast, and empty
// pagination or generic instructions obscure the only useful action.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { executeDiscordCommand } from "../src/discord-commands.ts";
import { renderDiscord } from "../src/discord-components.ts";
import { DiscordStore } from "../src/discord-store.ts";

const agent = {
  ...agentSchema.parse({
    name: "Dailyo",
    projectId: "22222222-2222-4222-8222-222222222222",
    task: "Find bugs.",
    maxCostCents: 100,
  }),
  id: "11111111-1111-4111-8111-111111111111",
  projectId: "22222222-2222-4222-8222-222222222222",
  createdAt: "2026-11-21T00:00:00Z",
};
const project = {
  ...projectSchema.parse({ origin: "https://example.test" }),
  id: agent.projectId,
  createdAt: agent.createdAt,
};
test("selecting a saved Discord agent produces the single usable start review", async () => {
  const calls: string[] = [];
  const result = await executeDiscordCommand(
    {
      origin: "https://lux.test",
      request: async <T>(path: string): Promise<T> => {
        calls.push(path);
        return (path.startsWith("/agents/") ? agent : project) as T;
      },
    },
    { name: "agent", argument: agent.id },
    "123456789012345678",
  );
  assert.equal(result.card?.kind, "chat-preview");
  const payload = JSON.stringify(
    renderDiscord(result, "https://lux.test", "ack-123456789012345678"),
  );
  assert.match(payload, /lux:chat-start:123456789012345678:/);
  assert.match(payload, /Projected cost limit/);
  assert.doesNotMatch(
    payload,
    /Estimated cost|Check readiness|Manual runs only|scheduled runs completed/,
  );
  assert.equal(calls.length, 2);
});

test("list cards show pagination only when another page exists", () => {
  const render = (total: number) =>
    JSON.stringify(
      renderDiscord(
        { text: "", card: { kind: "agents", agents: [agent], page: 0, total } },
        "https://lux.test",
        "receipt",
      ),
    );
  assert.doesNotMatch(render(1), /Select a record|Page 1 of 1|Previous|Next/);
  assert.match(render(26), /Next/);
  assert.match(render(26), /1 of 2/);
  const empty = JSON.stringify(
    renderDiscord(
      { text: "", card: { kind: "runs", runs: [], page: 0, total: 0 } },
      "https://lux.test",
      "receipt",
    ),
  );
  assert.match(empty, /No runs yet/);
  assert.doesNotMatch(
    empty,
    /No records|Create an agent to begin|Previous|Next/,
  );
});

test("a confirmed start consumes a pending preview before delivery can replay it", () => {
  const dir = mkdtempSync(join(tmpdir(), "lux-start-craft-"));
  const store = new DiscordStore(join(dir, "state.sqlite"), "test");
  try {
    store.add("preview", "agent", Date.now());
    store.reply("preview", "message");
    store.finish("preview", JSON.stringify({ text: "Start Dailyo?" }));
    store.watchRun("preview", "run");
    assert.equal(store.pendingResponses().length, 0);
    store.watchRun("preview", "run");
    assert.equal(store.watches().length, 1);
    assert.equal(store.watches()[0]!.progress_id, "message");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// A pending old delivery must not replace a newer selection in the same card.
test("navigating in one Discord card supersedes its previous delivery", () => {
  const dir = mkdtempSync(join(tmpdir(), "lux-card-navigation-"));
  const store = new DiscordStore(join(dir, "state.sqlite"), "test");
  try {
    store.add("list", "agents");
    store.reply("list", "card");
    store.finish("list", JSON.stringify({ text: "Agents" }));
    store.add("selection", "agent", Date.now(), "card");
    store.reply("selection", "card");
    store.finish("selection", JSON.stringify({ text: "Start Dailyo?" }));
    assert.deepEqual(
      store.pendingResponses().map((row) => row.id),
      ["selection"],
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
