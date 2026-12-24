// Failures: the wrong source or app supplies approval, a pending/failed check
// is accepted, removing the required GitGuardian rule disables this gate, or a
// scan that is still running fails the release, is ignored, or is awaited forever.
import test from "node:test";
import assert from "node:assert/strict";
import {
  finishedChecks,
  reviewedSecurity,
  mergedSecurityHead,
} from "../scripts/ci-security.mjs";

test("a dev merge uses only the approval on its own merged pull request head", () => {
  const sha = "a".repeat(40),
    head = "b".repeat(40);
  const pull = {
    merge_commit_sha: sha,
    merged_at: "2026-12-01T00:00:00Z",
    base: { ref: "dev", repo: { full_name: "luxagent-dev/lux" } },
    head: { sha: head },
  };
  assert.equal(mergedSecurityHead([pull], sha), head);
  for (const change of [
    { merge_commit_sha: "c".repeat(40) },
    { merged_at: null },
    { base: { ref: "main", repo: { full_name: "luxagent-dev/lux" } } },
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

test("a release waits a limited time for a running security scan", async () => {
  const scan = (status: string, conclusion: string | null = null) => ({
    total_count: 1,
    check_runs: [{ app: { id: 46505 }, status, conclusion }],
  });
  const settle = async (
    responses: { total_count: number; check_runs: object[] }[],
  ) => {
    let reads = 0,
      waits = 0;
    const checks = await finishedChecks(
      () => responses[Math.min(reads++, responses.length - 1)]!,
      async () => {
        waits++;
      },
    );
    return { checks, reads, waits };
  };
  const passed = scan("completed", "success");
  const later = await settle([scan("queued"), scan("in_progress"), passed]);
  assert.equal(later.checks, passed);
  assert.equal(later.waits, 2);
  // A finished scan, a failed scan or no scan returns at once.
  for (const response of [
    passed,
    scan("completed", "failure"),
    { total_count: 0, check_runs: [] },
  ]) {
    const result = await settle([response]);
    assert.equal(result.checks, response);
    assert.equal(result.waits, 0);
  }
  // A scan that never finishes stays unfinished, so the gate refuses it.
  const stuck = scan("in_progress");
  const result = await settle([stuck]);
  assert.equal(result.checks, stuck);
  assert.equal(result.reads, 13);
  await assert.rejects(settle([{ total_count: 101, check_runs: [] }]));
});
