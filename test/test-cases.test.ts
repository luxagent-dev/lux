// Failures: a viewport/theme/provider case is omitted or duplicated; a selected
// case silently runs nothing; receipts from another source can close the gate.
import test from "node:test";
import assert from "node:assert/strict";
import {
  caseTasks,
  caseValues,
  verifyCaseCoverage,
} from "../scripts/test-cases.mjs";

test("case partitions cover every original permutation exactly once", () => {
  const tasks = caseTasks("browser", [
    "test/review-browser.ts",
    "test/portrait-browser.ts",
    "test/bugs-home-browser.ts",
  ]);
  assert.equal(tasks.length, 11);
  assert.equal(new Set(tasks.map((task) => task.id)).size, 11);
  assert.deepEqual(
    tasks
      .filter((task) => task.file === "test/review-browser.ts")
      .map((task) => task.values),
    [
      { width: 390, theme: "light" },
      { width: 390, theme: "dark" },
      { width: 1440, theme: "light" },
      { width: 1440, theme: "dark" },
    ],
  );
  const source = "a".repeat(40);
  const receipts = [tasks.slice(0, 5), tasks.slice(5)].map((group) => ({
    sourceSha: source,
    passed: true,
    tasks: group.map((task) => task.id),
  }));
  verifyCaseCoverage(tasks, receipts, source);
  for (const invalid of [
    receipts.slice(1),
    [...receipts, receipts[0]],
    [{ ...receipts[0], passed: false }, receipts[1]],
    [{ ...receipts[0], sourceSha: "b".repeat(40) }, receipts[1]],
    [
      { ...receipts[0], tasks: [...receipts[0]!.tasks, "unknown"] },
      receipts[1],
    ],
  ])
    assert.throws(() => verifyCaseCoverage(tasks, invalid, source));
});

test("case selection preserves local full coverage and rejects an empty case", () => {
  assert.deepEqual(caseValues("width", [390, 1440], undefined), [390, 1440]);
  assert.deepEqual(caseValues("width", [390, 1440], { width: 390 }), [390]);
  assert.throws(() => caseValues("width", [390, 1440], { width: 320 }));
});

test("hosted cases own admin, public, customer, history, token and all six named-key journeys", () => {
  const tasks = caseTasks("hosted", [
    "test/hosted-browser.ts",
    "test/run-link-browser.ts",
  ]);
  assert.equal(tasks.length, 12);
  assert.equal(
    tasks.filter((task) => task.values.journey === "named").length,
    6,
  );
  assert.equal(
    tasks.filter((task) => task.values.journey === "customer").length,
    1,
  );
  assert.equal(
    tasks.filter((task) => task.values.journey === "token").length,
    1,
  );
});
