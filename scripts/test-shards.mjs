import assert from "node:assert/strict";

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
  // The first hosted machine starts a minute after the others, because it needs
  // the worker image, and its worker tests use most of its processor. Its share
  // of the other tests is what is left after this much of the others' work.
  const reserve = suite === "hosted" && count === 3 ? 800_000 : 0;
  const groups = Array.from({ length: count }, (_, index) => ({
    files: [],
    elapsed: index === 0 ? reserve : 0,
  }));
  let remaining = files.length;
  for (const file of [...files].sort(
    (a, b) => duration(b) - duration(a) || position.get(a) - position.get(b),
  )) {
    // A small inventory still needs a receipt from each machine.
    const empty = groups.filter((group) => !group.files.length);
    const eligible = remaining === empty.length ? empty : groups;
    const next = eligible.reduce((smallest, group) =>
      group.elapsed < smallest.elapsed ? group : smallest,
    );
    next.files.push(file);
    next.elapsed += duration(file);
    remaining--;
  }
  return groups.map((group) => group.files);
}
