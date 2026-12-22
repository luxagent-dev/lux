// The real OpenAI, Claude and Google clients against a synthetic network.
// Failure modes: requests to one provider leave no line, so its outage looks
// like nothing happened; the line does not say which provider; a refusal shows
// a status and hides the kind of error; the provider's own message, which can
// repeat the request, or the key ends up in the logs.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";
import { GoogleAgentsAPI } from "../src/google-provider.ts";
import { AgentsAPI } from "../src/provider.ts";

type Line = Record<string, unknown> & { detail?: Record<string, unknown> };

test("every model provider request leaves one line", async (t) => {
  const lines: Line[] = [];
  for (const method of ["log", "warn", "error"] as const)
    t.mock.method(console, method, (line: string) => {
      const event = JSON.parse(line) as Line;
      if (event.message === "provider.request") lines.push(event);
    });
  let answer: () => Response = () => new Response();
  t.mock.method(globalThis, "fetch", async () => answer());
  const key = "private-key-never-real";
  const google = new GoogleAgentsAPI(key, {
    get: async () => undefined,
    list: async () => [],
    save: async () => {},
  });
  const calls: [string, () => Promise<unknown>][] = [
    ["openai", () => new AgentsAPI(key).retrieve("session_1")],
    ["anthropic", () => new AnthropicAgentsAPI(key).retrieve("session_1")],
    ["google", () => google.request("/interactions/session_1")],
  ];
  const errors: Record<string, string> = {};
  for (const [provider, call] of calls) {
    lines.length = 0;
    answer = () =>
      Response.json(
        {
          type: "error",
          error: {
            type: "permission_error",
            status: "PERMISSION_DENIED",
            message: "private detail",
          },
        },
        {
          status: 403,
          headers: {
            "request-id": "req_synthetic",
            "x-request-id": "req_synthetic",
          },
        },
      );
    await assert.rejects(call(), (error: Error) => {
      errors[provider] = error.message;
      return true;
    });
    assert.equal(lines.length, 1, `${provider} refused a request`);
    assert.equal(lines[0]?.level, "warn");
    assert.match(JSON.stringify(lines[0]), new RegExp(`"${provider}"`));
    assert.match(JSON.stringify(lines[0]), /403/);

    lines.length = 0;
    answer = () => {
      throw new TypeError("fetch failed");
    };
    await assert.rejects(call());
    // A read can be tried again; each attempt leaves its own line.
    assert(lines.length >= 1, `${provider} could not be reached`);
    for (const line of lines) {
      assert.equal(line.level, "error");
      assert.match(JSON.stringify(line.error), /fetch failed/);
    }
    assert(!JSON.stringify(lines).includes(key));
  }
  assert.match(errors.anthropic!, /403, permission_error, req_synthetic/);
  assert.match(errors.google!, /403, PERMISSION_DENIED/);
  for (const provider of ["anthropic", "google"])
    assert(!errors[provider]!.includes("private detail"));

  await mkdir("test-results/provider-request-logs", { recursive: true });
  await writeFile(
    "test-results/provider-request-logs/receipt.json",
    JSON.stringify({ passed: true, errors }, null, 2),
  );
});
