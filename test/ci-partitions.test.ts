// Failures: a shard or non-test gate is absent, a failed or cancelled shard is
// accepted, or an artifact from another source/workflow attempt closes the gate.
import test from "node:test";
import assert from "node:assert/strict";
import {
  partitionPlan,
  verifyPartitions,
  configuredPartitionCounts,
} from "../scripts/ci-partitions.mjs";

test("the running workflow owns bounded partition counts across a pipeline upgrade", () => {
  assert.deepEqual(configuredPartitionCounts(undefined), {
    unit: 4,
    browser: 8,
    hosted: 3,
  });
  assert.deepEqual(
    configuredPartitionCounts('{"unit":6,"browser":8,"hosted":3}'),
    { unit: 6, browser: 8, hosted: 3 },
  );
  for (const value of [
    "{}",
    '{"unit":0,"browser":8,"hosted":3}',
    '{"unit":100,"browser":8,"hosted":3}',
    '{"unit":1.5,"browser":8,"hosted":3}',
    '{"unit":6,"browser":8,"hosted":3,"other":1}',
  ])
    assert.throws(() => configuredPartitionCounts(value));
});

test("a release requires the exact union of every suite and standalone gate", () => {
  const inventory = {
    unit: ["test/queue.test.ts", "test/auth.test.ts"],
    browser: ["test/review-browser.ts", "test/layout-browser.ts"],
    hosted: ["test/hosted-browser.ts"],
  };
  const expected = { sourceSha: "a".repeat(40), runId: "42", runAttempt: "1" };
  const plan = partitionPlan(inventory, { unit: 2, browser: 2, hosted: 2 });
  assert.deepEqual(
    partitionPlan(
      Object.fromEntries(
        Object.entries(inventory).map(([suite, files]) => [
          suite,
          [...files].reverse(),
        ]),
      ),
      { unit: 2, browser: 2, hosted: 2 },
    ),
    plan,
  );
  const receipts = plan.map((partition: any) => ({
    ...expected,
    ...partition,
    passed: true,
  }));
  verifyPartitions(plan, receipts, expected);
  for (const invalid of [
    receipts.slice(1),
    [...receipts, receipts[0]],
    receipts.map((r: any, i: number) => (i ? r : { ...r, passed: false })),
    receipts.map((r: any, i: number) => (i ? r : { ...r, runAttempt: "2" })),
    receipts.map((r: any, i: number) =>
      i ? r : { ...r, sourceSha: "b".repeat(40) },
    ),
    receipts.map((r: any, i: number) => (i ? r : { ...r, tasks: [] })),
    receipts.map((r: any) => ({
      ...r,
      tasks: r.tasks.filter(
        (task: string) => task !== "test/layout-browser.ts",
      ),
    })),
  ])
    assert.throws(() => verifyPartitions(plan, invalid, expected));
  assert.equal(
    plan.filter((p: any) => p.suite === "browser").flatMap((p: any) => p.tasks)
      .length,
    2,
  );
  assert.equal(
    plan.filter((p: any) => p.suite === "hosted").flatMap((p: any) => p.tasks)
      .length,
    3,
  );
  for (const gate of [
    "prepare",
    "images",
    "contracts",
    "security",
    "worker",
    "local",
  ])
    assert(plan.some((p: any) => p.suite === gate));
});
