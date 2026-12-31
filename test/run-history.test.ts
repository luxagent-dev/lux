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

import { elapsedRun, runBounds } from "../web/run-history.ts";

test("run duration keeps seconds and never invents a completion time", () => {
  const now = Date.parse(run.createdAt) + 134000;
  assert.equal(elapsedRun({ ...run, state: "running" }, now), "2m 14s");
  assert.equal(elapsedRun(run, now), "—");
  for (const [ms, label] of [
    [400, "<1s"],
    [51000, "51s"],
    [120000, "2m 00s"],
    [3602000, "1h 00m 02s"],
    [-1, "—"],
  ] as const)
    assert.equal(
      elapsedRun(
        {
          ...run,
          completedAt: new Date(Date.parse(run.createdAt) + ms).toISOString(),
        },
        now,
      ),
      label,
    );
});

test("Through includes the whole local day", () => {
  const bounds = runBounds({
    startedFrom: "2026-03-08",
    startedBefore: "2026-03-08",
  });
  assert.equal(bounds.startedFrom, new Date(2026, 2, 8).toISOString());
  assert.equal(bounds.startedBefore, new Date(2026, 2, 9).toISOString());
});

test("unreadable days leave the other local boundary intact", () => {
  const valid = "2026-03-08";
  for (const invalid of [
    "12026-01-01",
    "2026-02-31",
    "2026-13-01",
    "0000-01-01",
    "bad",
  ]) {
    assert.deepEqual(
      runBounds({ startedFrom: invalid, startedBefore: valid }),
      {
        startedFrom: undefined,
        startedBefore: new Date(2026, 2, 9).toISOString(),
      },
    );
    assert.deepEqual(
      runBounds({ startedFrom: valid, startedBefore: invalid }),
      {
        startedFrom: new Date(2026, 2, 8).toISOString(),
        startedBefore: undefined,
      },
    );
  }
  historySelection("a", {
    kind: "run",
    ...runBounds({ startedBefore: "9999-12-31" }),
  });
});
