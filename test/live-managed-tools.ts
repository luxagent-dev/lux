// Explicit bounded paid proof for the local-worker custom-tool protocol.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";
import { modelEstimate } from "../src/costs.ts";
import { modelPrice } from "../src/models.ts";
const budget = Number(process.env.LUX_LIVE_ALLOWANCE_CENTS);
assert(
  Number.isInteger(budget) && budget > 5 && budget <= 50,
  "Set an explicit acceptance allowance of at most 50 cents.",
);
assert(process.env.ANTHROPIC_API_KEY);
const api = new AnthropicAgentsAPI(process.env.ANTHROPIC_API_KEY);
api.budgetCents = budget;
const pending = new Map<string, string>();
api.resources = {
  remember: async (kind, id) => {
    pending.set(id, kind);
  },
  pending: async () => [...pending].map(([id, kind]) => ({ id, kind })),
  closed: async (id) => {
    pending.delete(id);
  },
};
const receipt: Record<string, unknown> = {
  provider: "anthropic",
  budgetCents: budget,
  startedAt: new Date().toISOString(),
};
let id: string | undefined;
try {
  const session = await api.create(
    "Call echo exactly once with value lux-agent-parity, then reply with its returned text. Do not do any other work.",
    [
      {
        type: "function",
        name: "echo",
        description: "Return the requested value",
        parameters: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
          additionalProperties: false,
        },
      },
    ],
    "Verify the echo tool.",
    randomUUID(),
    randomUUID(),
    "claude-sonnet-5-5",
  );
  id = session.id;
  receipt.sessionId = id;
  let supplied = false;
  for (let i = 0; i < 80; i++) {
    const current = await api.retrieve(id, false);
    if (current.status === "requires_action") {
      assert(!supplied, "The provider repeated a completed tool call.");
      const action = current.required_actions.find(
        (a) => a.type === "function_call",
      );
      assert(action?.type === "function_call");
      assert.equal(action.name, "echo");
      assert.deepEqual(action.arguments, { value: "lux-agent-parity" });
      await api.result(id, action, {
        success: true,
        output: "lux-agent-parity",
      });
      supplied = true;
    } else if (current.status === "idle") {
      assert(supplied);
      const turn = await api.latestTurn(id);
      assert.equal(turn?.status, "completed");
      assert.match(await api.finalAnswer(id, turn!.id), /lux-agent-parity/);
      receipt.usage = current.usage;
      receipt.estimatedMicros = modelEstimate(
        current.usage,
        modelPrice("claude-sonnet-5-5"),
      )?.micros;
      receipt.passed = true;
      break;
    } else assert.notEqual(current.status, "failed");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal(
    receipt.passed,
    true,
    "The custom tool session did not finish within its time limit.",
  );
} catch (error) {
  receipt.passed = false;
  receipt.error =
    error instanceof Error ? error.message : "Tool acceptance failed";
  process.exitCode = 1;
} finally {
  if (id) await api.closeSession(id);
  await api.cleanupAttempt();
  receipt.remainingResources = pending.size;
  await mkdir("test-results/live-anthropic", { recursive: true });
  await writeFile(
    "test-results/live-anthropic/custom-tools.json",
    JSON.stringify(receipt, null, 2),
  );
  console.log(JSON.stringify(receipt));
}
