import assert from "node:assert/strict";
import { test } from "node:test";
import { describeEvidence, suggestedAgentName } from "../web/model.ts";

test("evidence summaries use recorded facts without exposing entered values", () => {
  const evidence = {
    kind: "browser",
    action: { action: "fill", selector: "#password", value: "secret" },
    observation: { url: "https://example.test/login" },
  };
  assert.deepEqual(describeEvidence(evidence), {
    action: "Fill field",
    target: "#password",
    result: "Action recorded",
  });
  assert.equal(
    describeEvidence({ ...evidence, observation: { status: 404 } }).result,
    "HTTP 404 · Not found",
  );
  assert.equal(
    describeEvidence({
      ...evidence,
      observation: { status: 200, error: "Timed out" },
    }).result,
    "Failed: Timed out",
  );
  assert.equal(
    describeEvidence({
      ...evidence,
      observation: { blocked: ["https://other.test"] },
    }).result,
    "1 request blocked",
  );
  assert.equal(
    suggestedAgentName("  Check login\n and logout  "),
    "Check login and logout",
  );
  assert.equal(suggestedAgentName("a".repeat(120)).length, 80);
});
