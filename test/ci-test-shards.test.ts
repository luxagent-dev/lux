// Failures: a shard omits or duplicates a test, an unknown file is skipped, bad
// shard coordinates pass, or slow files pile into one group despite timings.
import test from "node:test";
import assert from "node:assert/strict";
import { balancedTestShards } from "../scripts/test-shards.mjs";

test("measured test groups cover every current file exactly once", () => {
  const files = ["long", "medium", "short", "unknown"];
  const groups = balancedTestShards(
    files,
    { long: 100, medium: 60, short: 40 },
    2,
  );
  assert.deepEqual(groups, [
    ["long", "short"],
    ["medium", "unknown"],
  ]);
  for (const count of [0, 1.5, 9])
    assert.throws(() => balancedTestShards(files, {}, count));
  assert.throws(() => balancedTestShards(["same", "same"], {}, 2));
});

// Seeded input order must survive equal estimates so fixture order remains replayable.
test("equal duration estimates preserve the seeded input order", () => {
  assert.deepEqual(
    balancedTestShards(["second", "first"], { second: 10, first: 10 }, 1),
    [["second", "first"]],
  );
});
