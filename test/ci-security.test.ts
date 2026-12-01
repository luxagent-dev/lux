// Failures: the wrong source or app supplies approval, a pending/failed check
// is accepted, or removing the required GitGuardian rule disables this gate.
import test from "node:test";
import assert from "node:assert/strict";
import { reviewedSecurity } from "../scripts/ci-security.mjs";

test("release security is bound to the required scanner and pinned source", () => {
  const sha = "a".repeat(40);
  const rules = [
    {
      type: "required_status_checks",
      parameters: {
        required_status_checks: [
          { context: "GitGuardian Security Checks", integration_id: 46505 },
        ],
      },
    },
  ];
  const check = {
    id: 1,
    head_sha: sha,
    name: "GitGuardian Security Checks",
    app: { id: 46505 },
    status: "completed",
    conclusion: "success",
  };
  assert.equal(reviewedSecurity(rules, [check], sha)[0].state, "passed");
  for (const change of [
    { head_sha: "b".repeat(40) },
    { app: { id: 1 } },
    { status: "in_progress" },
    { conclusion: "failure" },
    { conclusion: "skipped" },
  ])
    assert.throws(() =>
      reviewedSecurity(rules, [{ ...check, ...change }], sha),
    );
  assert.throws(() => reviewedSecurity([], [check], sha));
  assert.throws(() => reviewedSecurity(rules, [], sha));
});
