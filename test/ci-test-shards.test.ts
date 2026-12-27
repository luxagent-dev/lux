// Failures: a shard omits or duplicates a test, an unknown file is skipped, bad
// shard coordinates pass, or slow files pile into one group despite timings.
import test from "node:test";
import assert from "node:assert/strict";
import { testInventory } from "../scripts/ci-plan.mjs";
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

test("the worker machine gets less hosted work and keeps its receipt", () => {
  const files = Array.from({ length: 12 }, (_, i) => String(i));
  const times = Object.fromEntries(files.map((file) => [file, 120_000]));
  const groups = balancedTestShards(files, times, 3, "hosted");
  assert.deepEqual(
    groups.map((group) => group.length),
    [2, 5, 5],
  );
  assert.deepEqual(groups.flat().sort(), [...files].sort());
  assert.deepEqual(
    balancedTestShards(files.slice(0, 3), {}, 3, "hosted").map(
      (group) => group.length,
    ),
    [1, 1, 1],
  );
  assert.deepEqual(
    balancedTestShards(files, times, 3, "unit").map((group) => group.length),
    [4, 4, 4],
  );
});

// The rendering check needs a database and room to finish alongside other tests.
test("the rendering check starts on services 1 without moving other cases", () => {
  const render = "test/performance-render.ts";
  const { hosted } = testInventory();
  const files = hosted.filter((file) => file !== render);
  const times = Object.fromEntries(files.map((file) => [file, 120_000]));
  const before = balancedTestShards(files, times, 3, "hosted");
  const after = balancedTestShards(hosted, times, 3, "hosted");
  assert.deepEqual(after, [[render, ...before[0]!], ...before.slice(1)]);
  // The runner orders the chosen files again after the seeded shuffle.
  assert.equal(
    balancedTestShards([...before[0]!, render], times, 1, "hosted")[0]![0],
    render,
  );
});
