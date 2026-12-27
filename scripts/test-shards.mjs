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
  // The first hosted machine waits for the image and runs the worker tests.
  // Reserve 90 seconds on each of its four slots. On the dashboard release
  // the image alone took 123 seconds, while the app was ready in 59.
  const reserve = suite === "hosted" && count === 3 ? 4 * 90_000 : 0;
  const groups = Array.from({ length: count }, (_, index) => ({
    files: [],
    elapsed: index === 0 ? reserve : 0,
  }));
  // Use the worker machine's reserve without moving the other hosted cases.
  // The runner orders one shard again after shuffling. Start this long check
  // alongside the first three files so it cannot run alone at the end.
  const render = "test/performance-render.ts";
  const pending = [...files];
  if (
    suite === "hosted" &&
    (count === 3 || count === 1) &&
    position.has(render)
  ) {
    groups[0].files.push(render);
    pending.splice(position.get(render), 1);
  }
  let remaining = pending.length;
  for (const file of pending.sort(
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
