import assert from "node:assert/strict";
import { test } from "node:test";
import { componentCommand, renderDiscord } from "../src/discord-components.ts";
import {
  discordCommandSource,
  deliverDiscordResponse,
} from "../src/discord-bot.ts";
import {
  executeDiscordCommand,
  parseDiscordCommand,
} from "../src/discord-commands.ts";
import type { RunReport } from "../src/discord-commands.ts";
import { DiscordStore } from "../src/discord-store.ts";

// Failures: a missing/disabled control, malformed targets, accidental writes,
// stale replies, duplicate messages, or consuming Refresh after the first click.
const runId = "33333333-3333-4333-8333-333333333333";
const report = (state: RunReport["run"]["state"]): RunReport => ({
  run: {
    id: runId,
    agentId: "11111111-1111-4111-8111-111111111111",
    state,
    createdAt: "2026-11-27T12:00:00Z",
    actions: 3,
    snapshot: {
      agent: { name: "Stripe docs", mode: "vanilla", maxActions: 20 },
    },
  } as RunReport["run"],
  findings: [],
  coverage: [],
  resources: [],
  worker: null,
});
function controls(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(controls);
  if (!value || typeof value !== "object") return [];
  const item = value as Record<string, unknown>;
  return [item, ...controls(item.components)];
}
test("active and non-failure run cards expose an enabled read-only Refresh control", () => {
  for (const state of [
    "queued",
    "running",
    "paused",
    "blocked",
    "stopping",
    "cleaning",
    "completed",
    "stopped",
    "failed",
  ] as const) {
    const current = report(state);
    const payload = renderDiscord(
      { text: "", card: { kind: "run", run: current.run, report: current } },
      "https://lux.test",
      "receipt",
    );
    const refresh = controls(JSON.parse(JSON.stringify(payload))).filter(
      (item) => item.label === "Refresh",
    );
    if (state === "failed") {
      assert.equal(refresh.length, 0, state);
      continue;
    }
    assert.equal(refresh.length, 1, state);
    assert.equal(refresh[0]!.disabled, false, state);
    assert.equal(
      componentCommand(String(refresh[0]!.custom_id)),
      `status ${runId}`,
    );
  }
  assert.throws(() => componentCommand("lux:status:not-a-run"));
  assert.throws(() => componentCommand(`lux:status:${runId}:extra`));
});
test("repeated Refresh clicks fetch current state and edit the original message without starting a run", async () => {
  const store = new DiscordStore(":memory:", "refresh");
  const requests: string[] = [];
  const edits: string[] = [];
  try {
    for (const [index, state] of (
      ["running", "completed"] as const
    ).entries()) {
      const command = componentCommand(`lux:status:${runId}`);
      const source = discordCommandSource(
        command,
        "original-run-message",
        false,
      );
      assert.equal(source, "original-run-message");
      const id = `click-${index}`;
      assert(store.add(id, command, Date.now(), source));
      store.reply(id, source);
      const result = await executeDiscordCommand(
        {
          origin: "https://lux.test",
          async request<T>(path: string, method = "GET") {
            assert.equal(method, "GET");
            assert.equal(path, `/runs/${runId}`);
            requests.push(path);
            return report(state) as T;
          },
        },
        parseDiscordCommand(command),
        id,
      );
      assert.equal(result.runId, undefined);
      store.finish(id, JSON.stringify(result));
      await deliverDiscordResponse(store, store.pendingResponses()[0]!, {
        async edit(message, updated) {
          assert.equal(message, source);
          assert(updated.card?.kind === "run");
          assert.equal(updated.card.run.state, state);
          edits.push(state);
        },
        async send() {
          throw Error("Refresh must edit the existing run message");
        },
      });
      assert.equal(store.pendingResponses().length, 0);
      assert.equal(store.watches().length, 0);
    }
    assert.equal(requests.length, 2);
    assert.deepEqual(edits, ["running", "completed"]);
  } finally {
    store.close();
  }
});
