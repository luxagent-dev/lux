import assert from "node:assert/strict";

// These fail when the machine is slow, so they avoid machines with other work.
const timedTests = ["test/enterprise-directory.ts"];

export function balancedTestShards(files, durations, count, suite = "") {
  assert(Number.isInteger(count) && count >= 1 && count <= 8);
  assert.equal(new Set(files).size, files.length, "Duplicate test file.");
  const position = new Map(files.map((file, index) => [file, index]));
  const measured = Object.values(durations)
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);
  const fallback = measured[Math.floor(measured.length / 2)] || 1000;
  const duration = (file) =>
    Number.isFinite(durations[file]) && durations[file] > 0
      ? durations[file]
      : fallback;
  // Some machines also do other work, given here as milliseconds of these tests.
  // - The first browser machine also runs the checks that are not split.
  // - The second browser machine also builds and checks the self-hosted server.
  // - The first hosted machine also runs the worker and local checks, and the
  //   last one the second part of the unit tests, which is the smaller part.
  const reserved =
    {
      "unit/2": [0, 650_000],
      "browser/2": [0, 60_000],
      "hosted/4": [800_000, 0, 0, 700_000],
    }[`${suite}/${count}`] ?? [];
  const groups = Array.from({ length: count }, (_, index) => ({
    files: [],
    elapsed: reserved[index] ?? 0,
  }));
  let remaining = files.length;
  for (const file of [...files].sort(
    (a, b) => duration(b) - duration(a) || position.get(a) - position.get(b),
  )) {
    // A small inventory still needs a receipt from each machine.
    const empty = groups.filter((group) => !group.files.length);
    const quiet = timedTests.includes(file)
      ? groups.filter((_, index) => !reserved[index])
      : [];
    const eligible =
      remaining === empty.length ? empty : quiet.length ? quiet : groups;
    const next = eligible.reduce((smallest, group) =>
      group.elapsed < smallest.elapsed ? group : smallest,
    );
    next.files.push(file);
    next.elapsed += duration(file);
    remaining--;
  }
  return groups.map((group) => group.files);
}
