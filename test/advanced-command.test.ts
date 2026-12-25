import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseAdvancedCommand,
  resolveAdvancedCommand,
  normalizeSlackCommand,
} from "../src/advanced-command.ts";

// Failure cases: escaped/foreign paths, malformed bodies, secret-bearing URLs,
// unsafe GET bodies, ambiguous names, and silently overriding explicit settings.
test("advanced commands preserve explicit limits and reach any API operation", async () => {
  assert.deepEqual(
    parseAdvancedCommand(
      'launch https://docs.stripe.com {"model":"gpt-6-luna","maxCostCents":25}',
    ),
    {
      method: "POST",
      path: "/setup",
      body: {
        project: { origin: "https://docs.stripe.com" },
        agent: {
          name: "docs.stripe.com",
          model: "gpt-6-luna",
          maxCostCents: 25,
        },
        start: true,
        reuseProject: true,
      },
    },
  );
  const request = parseAdvancedCommand(
    'api POST /runs/11111111-1111-4111-8111-111111111111/control {"command":"stop"}',
  );
  assert.equal(request?.method, "POST");
  assert.deepEqual(request?.body, { command: "stop" });
  assert.equal(parseAdvancedCommand("help"), null);
  for (const value of [
    "api GET //elsewhere.test",
    "api GET /../tokens",
    "api GET /%2e%2e/tokens",
    "api GET /state#x",
    "api GET /state?x=y",
    "api GET https://other.test",
    "api GET /state {}",
    "api POST /setup [1]",
    "api POST /setup nope",
    "launch https://a:b@example.com",
    "launch https://example.com?token=x",
    "launch file:///etc/passwd",
    "launch https://example.com []",
  ])
    assert.throws(() => parseAdvancedCommand(value), value);
  const id = "11111111-1111-4111-8111-111111111111";
  const fetchAgents = async () => [{ id, name: "Stripe docs" }];
  assert.equal(
    (await resolveAdvancedCommand("run Stripe docs", fetchAgents))?.path,
    `/agents/${id}/runs`,
  );
  await assert.rejects(
    resolveAdvancedCommand("run Stripe docs", async () => [
      ...(await fetchAgents()),
      ...(await fetchAgents()),
    ]),
    /unique|ambiguous/i,
  );
  await assert.rejects(
    resolveAdvancedCommand("run Missing", fetchAgents),
    /not found/i,
  );
});

test("API paths allow root and trailing slashes but reject empty segments", () => {
  for (const path of ["/", "/agents/", "/Agents_1/run-2/"]) {
    assert.deepEqual(parseAdvancedCommand(`api GET ${path}`), {
      method: "GET",
      path,
    });
  }
  for (const path of ["//", "/agents//", "/agents//runs"]) {
    assert.throws(
      () => parseAdvancedCommand(`api GET ${path}`),
      /Use an API path/,
    );
  }
});

test("a long API path that isn't allowed is refused quickly", () => {
  const started = performance.now();
  assert.throws(
    () => parseAdvancedCommand(`api GET /${"a".repeat(28)}!`),
    /Use an API path/,
  );
  assert(performance.now() - started < 500);
});

test("Slack formatting preserves command JSON and target URLs", () => {
  assert.equal(
    normalizeSlackCommand(
      'launch <https://docs.stripe.com|Stripe> {"task":"Check A &amp; B"}',
    ),
    'launch https://docs.stripe.com {"task":"Check A & B"}',
  );
  assert.equal(
    normalizeSlackCommand(
      'api POST /projects {"origin":"<https://example.com>"}',
    ),
    'api POST /projects {"origin":"https://example.com"}',
  );
});
