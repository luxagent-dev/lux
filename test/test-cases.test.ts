// Failures: a viewport/theme/journey case is omitted or duplicated; a selected
// case silently runs nothing; receipts from another source can close the gate.
import test from "node:test";
import assert from "node:assert/strict";
import {
  addressJourneys,
  filterJourneys,
  caseTasks,
  caseValues,
  verifyCaseCoverage,
} from "../scripts/test-cases.mjs";

test("functional journeys run once and UI permutations are covered exactly once", () => {
  const tasks = caseTasks("browser", [
    "test/review-browser.ts",
    "test/portrait-browser.ts",
    "test/session-expiry-browser.ts",
  ]);
  assert.equal(tasks.length, 6);
  assert.equal(new Set(tasks.map((task) => task.id)).size, 6);
  assert.deepEqual(
    tasks
      .filter((task) => task.file === "test/review-browser.ts")
      .map((task) => task.values),
    [{}],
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

test("hosted recurring cases own customer, token and one named-key journey", () => {
  const tasks = caseTasks("hosted", [
    "test/hosted-browser.ts",
    "test/run-link-browser.ts",
  ]);
  assert.equal(tasks.length, 4);
  assert.equal(
    tasks.filter((task) => task.values.journey === "named").length,
    1,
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

test("hosted sign-in runs each of the four journeys exactly once", () => {
  const tasks = caseTasks("hosted", ["test/sign-in-page-browser.ts"]);
  assert.deepEqual(tasks.map((task) => task.values.journey).sort(), [
    "desktop",
    "forms",
    "phone",
    "recovery",
  ]);
});

// A case's measured duration must replace its old fraction of the monolithic
// file; both the workflow plan and executable runner use this same weighting.
test("recorded case timings override file fractions and unknown cases stay balanced", async () => {
  const { caseDurations } = await import("../scripts/test-cases.mjs");
  const tasks = caseTasks("browser", [
    "test/portrait-browser.ts",
    "test/new-browser.ts",
  ]);
  const first = tasks[0]!;
  const durations = caseDurations(tasks, {
    "test/portrait-browser.ts": 4000,
    [first.id]: 2000,
  });
  assert.equal(durations[first.id], 2000);
  assert.equal(durations[tasks[1]!.id], 1000);
  assert(durations["test/new-browser.ts"] >= 1000);
});

test("next-address runs each journey once and rejects unknown names", () => {
  const tasks = caseTasks("hosted", ["test/next-address-browser.ts"]);
  assert.deepEqual(tasks.map((task) => task.values.journey).sort(), [
    "company-desktop",
    "company-phone",
    "links",
    "personal-desktop",
    "personal-phone",
  ]);
  assert.throws(
    () => caseValues("journey", addressJourneys, { journey: "missing" }),
    /Unknown journey case/,
  );
});

test("finding-list-filters runs each journey once and rejects unknown names", () => {
  const tasks = caseTasks("hosted", ["test/finding-list-filters-browser.ts"]);
  assert.deepEqual(tasks.map((task) => task.values.journey).sort(), [
    "desktop",
    "desktop-views",
    "older",
    "older-views",
    "phone",
  ]);
  assert.throws(
    () => caseValues("journey", filterJourneys, { journey: "missing" }),
    /Unknown journey case/,
  );
});
