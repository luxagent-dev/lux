// Failures: the timing gate waits for itself, accepts a spoofed security check,
// treats pending/missing checks as success, or overlooks a completed failure.
import test from "node:test";
import assert from "node:assert/strict";
import { externalCheckResults } from "../scripts/ci-required-checks.mjs";

test("development timing requires the configured external checks and their owning apps", () => {
  const rules = [
    {
      type: "required_status_checks",
      parameters: {
        required_status_checks: [
          { context: "test", integration_id: 15368 },
          { context: "security", integration_id: 46505 },
        ],
      },
    },
  ];
  const result = (checks: unknown[]) => externalCheckResults(rules, checks);
  assert.equal(result([])[0].state, "pending");
  assert.equal(
    result([
      {
        name: "security",
        app: { id: 1 },
        status: "completed",
        conclusion: "success",
      },
    ])[0].state,
    "pending",
  );
  for (const conclusion of [
    "success",
    "neutral",
    "failure",
    "cancelled",
    "skipped",
  ])
    assert.equal(
      result([
        {
          name: "security",
          app: { id: 46505 },
          status: "completed",
          conclusion,
        },
      ])[0].state,
      ["success", "neutral"].includes(conclusion) ? "passed" : "failed",
    );
  assert.equal(
    result([{ name: "security", app: { id: 46505 }, status: "in_progress" }])[0]
      .state,
    "pending",
  );
});
