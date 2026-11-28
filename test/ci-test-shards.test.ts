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
  assert.deepEqual(groups.flat().sort(), [...files].sort());
  for (const count of [0, 1.5, 9])
    assert.throws(() => balancedTestShards(files, {}, count));
  assert.throws(() => balancedTestShards(["same", "same"], {}, 2));
});
