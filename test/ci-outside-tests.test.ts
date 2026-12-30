// Failures: a new browser test is in no list, so it never runs; a test outside
// the release runs in it too; a machine that stopped counts as a pass; a
// test split over machines counts more than once in a round; a
// failure opens a second issue, or trusts an issue that someone else wrote; or a
// manual run accepts a file or a number of rounds that the plan cannot have.
import test from "node:test";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import { testInventory } from "../scripts/ci-plan.mjs";
import {
  countResults,
  groupFiles,
  issueChanges,
  machineName,
  outsidePlan,
  summaryText,
} from "../scripts/outside-tests.mjs";

const commit = "a".repeat(40);
const url = "https://github.com/luxagent-dev/lux/actions/runs/1";
const inventory = {
  browser: ["test/a-browser.ts"],
  ui: ["test/b-browser.ts"],
  outside: ["test/c-browser.ts"],
  hosted: ["test/d-browser.ts"],
};

test("every browser test is in one list", () => {
  const { browser, ui, hosted, outside } = testInventory();
  const elsewhere = [
    // What the public page tests share.
    "test/site-browser.ts",
    // bun run ci:traces
    "test/traces-browser.ts",
    // These need a database and run by hand.
    "test/browser-diagnostics-browser.ts",
    "test/enterprise-browser.ts",
    "test/performance-browser.ts",
  ];
  const lists = [browser, ui, hosted, outside, elsewhere].flat();
  assert.deepEqual(
    lists.filter((file, i) => lists.indexOf(file) !== i),
    [],
  );
  assert.deepEqual(
    globSync("test/*-browser.ts").filter((file) => !lists.includes(file)),
    [],
    "Add a new browser test to test:outside in package.json.",
  );
});

test("a run covers browser tests in every round and hosted tests once, or only the chosen tests", () => {
  const groups = groupFiles(inventory);
  assert.deepEqual(groups, {
    outside: ["test/c-browser.ts"],
    release: ["test/a-browser.ts", "test/b-browser.ts"],
    hosted: ["test/d-browser.ts"],
  });
  const plan = outsidePlan(groups, "2");
  assert.equal(plan.length, 11);
  assert.equal(new Set(plan.map(machineName)).size, 11);
  assert.equal(plan.filter(({ group }) => group === "hosted").length, 3);
  assert.deepEqual(
    outsidePlan(groupFiles(inventory, " test/c-browser.ts\n"), "20").map(
      ({ group, shards }) => `${group}/${shards}`,
    ),
    Array(20).fill("chosen/1"),
  );
  assert.throws(() => groupFiles(inventory, "test/c-browser.ts; id"));
  for (const rounds of ["0", "21", "1.5", "two"])
    assert.throws(() => outsidePlan(groups, rounds));
});

test("a machine without a usable report is neither a pass nor a failed test", () => {
  const plan = outsidePlan({ chosen: ["test/c-browser.ts"] }, "6");
  const report = {
    sourceSha: commit,
    files: ["test/c-browser.ts"],
    failedTests: [] as { file: string | null; name: string }[],
    passed: true,
  };
  const failure = { file: "test/c-browser.ts", name: "c" };
  const reports = [
    report,
    { ...report, failedTests: [failure, failure], passed: false },
    undefined,
    { ...report, sourceSha: "b".repeat(40) },
    { ...report, passed: false },
    { ...report, failedTests: [{ file: null, name: "?" }], passed: false },
  ];
  const results = countResults(
    plan,
    (name: string) =>
      reports[plan.findIndex((machine) => machineName(machine) === name)],
    commit,
  );
  assert.deepEqual(results.tests, {
    "test/c-browser.ts": { runs: 2, failed: 1 },
  });
  assert.deepEqual(results.missing, plan.slice(2).map(machineName));
  const text = summaryText(results, commit);
  assert.match(text, /Failed: test\/c-browser\.ts \(1 of 2\)/);
  assert.match(text, /browser-result-chosen-1-3/);
});

test("a test whose cases run on several machines counts once in each round", () => {
  const plan = outsidePlan({ release: ["test/a-browser.ts"] }, "2");
  const bad = { file: "test/a-browser.ts", name: "a" };
  const { tests } = countResults(
    plan,
    (name: string) => ({
      sourceSha: commit,
      files: ["test/a-browser.ts"],
      failedTests: name === "browser-result-release-1-2" ? [bad] : [],
      passed: name !== "browser-result-release-1-2",
    }),
    commit,
  );
  assert.deepEqual(tests, { "test/a-browser.ts": { runs: 2, failed: 1 } });
});

test("a failure opens one issue and then adds to it", () => {
  const results = {
    tests: {
      "test/a-browser.ts": { runs: 3, failed: 1 },
      "test/b-browser.ts": { runs: 3, failed: 0 },
      "test/c-browser.ts": { runs: 3, failed: 3 },
    },
  };
  const options = { commit, url, inventory };
  const opened = issueChanges(results, [], options);
  assert.deepEqual(
    opened.map(({ title }) => title),
    [
      "Browser test fails: test/a-browser.ts",
      "Browser test fails: test/c-browser.ts",
    ],
  );
  assert.match(opened[0]!.body, /Failed 1 of 3 runs/);
  assert.match(opened[0]!.body, /it can stop one/);
  assert.match(opened[1]!.body, /Releases don't run this test/);
  const [a, c] = opened;
  const changes = issueChanges(
    results,
    [
      { number: 7, author: "github-actions[bot]", body: a!.body },
      { number: 8, author: "someone", body: c!.body },
    ],
    options,
  );
  assert.equal(changes[0]!.number, 7);
  assert.equal(changes[0]!.title, undefined);
  assert.equal(changes[1]!.number, undefined);
  assert.equal(changes[1]!.title, c!.title);
});

test("the workflow cannot run on a pull request, and only its report may open issues", () => {
  const { on, env, permissions, jobs } = parse(
    readFileSync(".github/workflows/outside-tests.yml", "utf8"),
  );
  assert.deepEqual(Object.keys(on).sort(), ["schedule", "workflow_dispatch"]);
  assert.deepEqual(permissions, { contents: "read" });
  assert.equal(env.LUX_TEST_MATRIX, "full");
  assert.deepEqual(
    Object.keys(jobs).filter((name) => jobs[name].permissions),
    ["report"],
  );
  assert.match(
    jobs.report.steps.find((step: any) => step.run?.includes("report")).run,
    /github\.ref_name == 'main' && '--issues'/,
  );
});
