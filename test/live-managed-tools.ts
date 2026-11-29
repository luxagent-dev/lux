// Explicit bounded paid proof for the local-worker custom-tool protocol.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import {
  GoogleAgentsAPI,
  memoryGoogleJournal,
} from "../src/google-provider.ts";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";
import { modelEstimate } from "../src/costs.ts";
import { modelPrice } from "../src/models.ts";
const budget = Number(process.env.LUX_LIVE_ALLOWANCE_CENTS);
assert(
  Number.isInteger(budget) && budget > 5 && budget <= 50,
  "Set an explicit acceptance allowance of at most 50 cents.",
);
const provider = process.argv[2] || "anthropic";
assert(["anthropic", "google"].includes(provider));
const model = provider === "google" ? "gemini-4-hydrogen" : "claude-sonnet-5-5";
const key =
  provider === "google"
    ? process.env.GEMINI_API_KEY
    : process.env.ANTHROPIC_API_KEY;
assert(key);
const api =
  provider === "google"
    ? new GoogleAgentsAPI(key, memoryGoogleJournal())
    : new AnthropicAgentsAPI(key);
api.budgetCents = budget;
const pending = new Map<string, string>();
const transport = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const response = await transport(input, init);
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (
    url.hostname === "generativelanguage.googleapis.com" &&
    url.pathname.endsWith("/interactions") &&
    init?.method === "POST"
  ) {
    const raw = await response.clone().json();
    console.log(JSON.stringify({ interactionId: raw.id, status: raw.status }));
  }
  return response;
};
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
  provider,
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
    model,
  );
  id = session.id;
  receipt.sessionId = id;
  if (provider === "google") {
    await api.message(
      id,
      "This queued instruction must be discarded when paused.",
    );
    await api.cancel(id);
    for (let i = 0; i < 30; i++) {
      const stopped = await api.retrieve(id, false);
      if (["idle", "failed"].includes(stopped.status)) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal((await api.retrieve(id, false)).status, "idle");
    receipt.pauseCancelled = true;
    await api.message(
      id,
      "Resume: verify echo with lux-agent-parity, then finish.",
    );
    receipt.resumed = true;
  }
  let supplied = false;
  for (let i = 0; i < (provider === "google" ? 200 : 80); i++) {
    const current: import("../src/managed-session.ts").ManagedSession =
      await api.retrieve(id, false);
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
        modelPrice(model),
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
  try {
    if (id) await api.closeSession(id);
    await api.cleanupAttempt();
  } catch (error) {
    receipt.cleanupError =
      error instanceof Error ? error.message : "Cleanup failed";
    process.exitCode = 1;
  }
  receipt.remainingResources = pending.size;
  await mkdir(`test-results/live-${provider}`, { recursive: true });
  await writeFile(
    `test-results/live-${provider}/custom-tools.json`,
    JSON.stringify(receipt, null, 2),
  );
  console.log(JSON.stringify(receipt));
}
