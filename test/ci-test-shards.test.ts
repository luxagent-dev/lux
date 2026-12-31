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

test("the service machine with other work gets less hosted work and keeps its receipt", () => {
  const files = Array.from({ length: 18 }, (_, i) => String(i));
  const times = Object.fromEntries(files.map((file) => [file, 120_000]));
  const groups = balancedTestShards(files, times, 4, "hosted");
  // The first also builds the worker image and runs the worker checks.
  const [first, ...others] = groups.map((group) => group.length);
  assert(first! >= 1 && first! < Math.min(...others));
  assert.deepEqual(groups.flat().sort(), [...files].sort());
  assert.deepEqual(
    balancedTestShards(files.slice(0, 4), {}, 4, "hosted").map(
      (group) => group.length,
    ),
    [1, 1, 1, 1],
  );
  assert.deepEqual(
    balancedTestShards(files, times, 3, "unit").map((group) => group.length),
    [6, 6, 6],
  );
});

// On a machine with other work, this test starts fewer runs in time and fails.
test("a test that checks speed gets a machine without other work", () => {
  const timed = "test/enterprise-directory.ts";
  // A short test goes last, to whichever machine then has the least work.
  for (let others = 56; others < 64; others++) {
    const files = [timed, ...Array.from({ length: others }, (_, i) => `${i}`)];
    const times: Record<string, number> = Object.fromEntries(
      files.map((file) => [file, 60_000]),
    );
    times[timed] = 1;
    const groups: string[][] = balancedTestShards(files, times, 4, "hosted");
    assert(
      [1, 2, 3].includes(groups.findIndex((group) => group.includes(timed))),
    );
    assert.deepEqual(groups.flat().sort(), [...files].sort());
  }
  // Without a quiet machine it still runs.
  assert.deepEqual(balancedTestShards([timed], {}, 1, "hosted"), [[timed]]);
});

// Video tools take over 10 seconds to install, and only the last unit machine
// always has them. A new balance once moved this test and cost another machine
// that time. Failures: the test follows the balance, a machine is left empty,
// or a single machine loses the test.
test("the test that needs video tools runs where they are always installed", () => {
  const video = "test/repair.test.ts";
  for (let others = 1; others < 40; others++) {
    const files = [video, ...Array.from({ length: others }, (_, i) => `${i}`)];
    for (const time of [1, 60_000, 900_000]) {
      const groups: string[][] = balancedTestShards(
        files,
        { [video]: time },
        2,
        "unit",
      );
      assert(groups[1]!.includes(video));
      assert(groups[0]!.length);
      assert.deepEqual(groups.flat().sort(), [...files].sort());
    }
  }
  assert.deepEqual(balancedTestShards([video], {}, 1, "unit"), [[video]]);
});
