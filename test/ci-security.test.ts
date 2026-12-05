// Failures: the wrong source or app supplies approval, a pending/failed check
// is accepted, or removing the required GitGuardian rule disables this gate.
import test from "node:test";
import assert from "node:assert/strict";
import {
  reviewedSecurity,
  mergedSecurityHead,
} from "../scripts/ci-security.mjs";

test("a dev merge uses only the approval on its own merged pull request head", () => {
  const sha = "a".repeat(40),
    head = "b".repeat(40);
  const pull = {
    merge_commit_sha: sha,
    merged_at: "2026-12-01T00:00:00Z",
    base: { ref: "dev", repo: { full_name: "gholtzap/lux" } },
    head: { sha: head },
  };
  assert.equal(mergedSecurityHead([pull], sha), head);
  for (const change of [
    { merge_commit_sha: "c".repeat(40) },
    { merged_at: null },
    { base: { ref: "main", repo: { full_name: "gholtzap/lux" } } },
  ])
    assert.throws(() => mergedSecurityHead([{ ...pull, ...change }], sha));
  assert.throws(() => mergedSecurityHead([pull, pull], sha));
});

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
  const bridgeRules = [
    {
      ...rules[0],
      parameters: {
        required_status_checks: [
          ...rules[0]!.parameters.required_status_checks,
          { context: "Mac mini CI" },
        ],
      },
    },
  ];
  const bridge = {
    sha,
    statuses: [{ context: "Mac mini CI", state: "success" }],
  };
  assert.equal(
    reviewedSecurity(bridgeRules, [check], sha, bridge)[1].state,
    "passed",
  );
  assert.throws(() =>
    reviewedSecurity(bridgeRules, [check], sha, {
      ...bridge,
      sha: "b".repeat(40),
    }),
  );
  assert.throws(() =>
    reviewedSecurity(bridgeRules, [check], sha, { sha, statuses: [] }),
  );
});
