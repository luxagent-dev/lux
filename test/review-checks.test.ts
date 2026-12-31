import assert from "node:assert/strict";
import { test } from "node:test";
import { checkBlocker } from "../src/review-checks.ts";

const empty = { total_count: 0, state: "pending" };
const runs = (...states: string[]) => ({
  total_count: states.length,
  check_runs: states.map((state) => ({
    status: state.startsWith("done:") ? "completed" : state,
    conclusion: state.startsWith("done:") ? state.slice(5) : null,
  })),
});

test("only a reported job or commit status can be running", () => {
  for (const state of [
    "queued",
    "requested",
    "pending",
    "waiting",
    "in_progress",
  ])
    assert.equal(checkBlocker(runs(state), empty).mergeIssue, "checks_running");
  assert.equal(
    checkBlocker(runs(), { total_count: 1, state: "pending" }).mergeIssue,
    "checks_running",
  );
  assert.match(checkBlocker(runs(), empty).mergeBlocker, /any checks/);
  for (const checks of [
    runs(),
    runs("unrecognized"),
    runs("completed"),
    runs("done:neutral", "done:skipped"),
    runs("done:action_required"),
    runs("done:cancelled"),
    { ...runs("done:success"), total_count: 101 },
  ]) {
    const result = checkBlocker(checks, empty);
    assert.equal(result.mergeIssue, undefined);
    assert(result.mergeBlocker);
  }
});

test("known failures take precedence over unfinished checks", () => {
  for (const state of ["failure", "timed_out"])
    assert.equal(
      checkBlocker(runs("queued", "done:" + state), empty).mergeIssue,
      "checks_failed",
    );
  for (const state of ["error", "failure"])
    assert.equal(
      checkBlocker(runs("in_progress"), { total_count: 1, state }).mergeIssue,
      "checks_failed",
    );
});
