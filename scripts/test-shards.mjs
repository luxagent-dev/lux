import assert from "node:assert/strict";

// These fail when the machine is slow, so they avoid machines with other work.
const timedTests = ["test/enterprise-directory.ts"];
// These need ffmpeg. The first browser machine always has it and also runs the
// last part of the unit tests, so no other machine has to install it.
export const videoTests = ["test/repair.test.ts"];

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
  // - The first browser machine also runs the checks that are not split and the
  //   second part of the unit tests, which is the smaller part.
  // - The second browser machine also builds and checks the self-hosted server.
  // - The first service machine also builds the worker image and runs its checks.
  const reserved =
    {
      "unit/2": [0, 740_000],
      "browser/2": [500_000, 150_000],
      "hosted/4": [600_000, 0, 0, 0],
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
    const free = remaining === empty.length ? empty : groups;
    const suited = free.filter((group) =>
      videoTests.includes(file)
        ? group === groups.at(-1)
        : !timedTests.includes(file) || !reserved[groups.indexOf(group)],
    );
    const eligible = suited.length ? suited : free;
    const next = eligible.reduce((smallest, group) =>
      group.elapsed < smallest.elapsed ? group : smallest,
    );
    next.files.push(file);
    next.elapsed += duration(file);
    remaining--;
  }
  return groups.map((group) => group.files);
}

// These service tests call the API code directly, so they can run before the app
// is built. A test that starts the app must not be listed.
export const testsWithoutApp = [
  "test/enterprise-audit.ts",
  "test/enterprise-billing-controls.ts",
  "test/enterprise-data-controls.ts",
  "test/enterprise-directory.ts",
  "test/enterprise-operations.ts",
  "test/enterprise-private-connectors.ts",
  "test/enterprise-roles.ts",
  "test/enterprise-run-admission.ts",
  "test/enterprise-security-policies.ts",
  "test/enterprise-service-accounts.ts",
  "test/enterprise-sso.ts",
  "test/enterprise-workspaces-http.ts",
  "test/feedback-http.ts",
  "test/fix-feed-api.ts",
  "test/synthetics-report-http.ts",
  "test/workspace-invitation-email-http.ts",
];
