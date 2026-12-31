import test from "node:test";
import assert from "node:assert/strict";
import {
  historyResult,
  historyType,
  matchesRunHistory,
} from "../src/run-history.ts";
import { historySelection } from "../src/workspace-history.ts";

const run = { state: "completed", createdAt: "2026-03-01T00:00:00Z" } as const;
const check = {
  ...run,
  fixCheck: { findingId: "a" },
  fixResult: { status: "still_failing", evidenceId: "b" },
} as const;
test("completed checks can reproduce bugs without an execution failure", () => {
  assert.equal(historyType(check), "Verify");
  assert.equal(historyResult(check), "Bug still present");
  assert.equal(historyResult({ ...check, state: "failed" }), undefined);
  assert.equal(
    historyResult({ ...check, uncertainWrite: true }),
    "Inconclusive",
  );
  assert.equal(
    historyResult({ ...run, regressionResult: "passed" }),
    "Fix verified",
  );
  assert.equal(historyResult({ ...run, repeatBugs: 1 }), "Bugs found");
  assert.equal(historyResult(run), "No bugs found");
  assert.equal(historyResult({ ...run, repairFindingId: "a" }), "Inconclusive");
});
test("history intersects filters, binds cursors and excludes the upper bound", () => {
  const filters = {
    runType: "Verify",
    runState: "completed",
    runResult: "Bug still present",
    startedFrom: run.createdAt,
    startedBefore: "2026-03-02T00:00:00Z",
  };
  assert.ok(matchesRunHistory(check, filters));
  for (const changes of [
    { runState: "failed" },
    { runType: "Scan" },
    { runResult: "Fix verified" },
    { startedBefore: run.createdAt },
  ]) {
    const next = { ...filters, ...changes };
    assert.ok(!matchesRunHistory(check, next));
    assert.notEqual(
      historySelection("a", { kind: "run", ...filters }).query,
      historySelection("a", { kind: "run", ...next }).query,
    );
  }
  assert.throws(() => historySelection("a", { kind: "agent", ...filters }));
});
