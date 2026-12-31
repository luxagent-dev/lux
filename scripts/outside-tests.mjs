// Runs the browser tests that a release leaves out, and repeats the browser
// tests of a release on one commit. It also runs the hosted tests once. All of
// them check every pair of widths and color schemes, which a release does not.
// Nothing here can stop a merge or a release.
//
//   plan     prints the machines of one run as a job matrix
//   files    prints the tests of a group
//   report   reads their results, writes the summary and, with --issues, opens
//            one issue for each failed test or adds to the open one
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { testInventory } from "./ci-plan.mjs";
import { repository } from "../src/repository.ts";

/** @typedef {{group: string, shard: number, shards: number, round: number}} Machine */

export function groupFiles(inventory, tests = "") {
  const release = [...new Set([...inventory.browser, ...inventory.ui])].sort();
  const chosen = tests.split(/\s+/).filter(Boolean);
  for (const file of chosen)
    assert(
      release.includes(file) || inventory.outside.includes(file),
      `${file} is not in test:browser, test:ui or test:outside.`,
    );
  return chosen.length
    ? { chosen }
    : { outside: [...inventory.outside], release, hosted: inventory.hosted };
}

/** @returns {Machine[]} */
export function outsidePlan(groups, rounds = "3") {
  assert(/^([1-9]|1[0-9]|20)$/.test(rounds), "Choose between 1 and 20 rounds.");
  return Array.from({ length: Number(rounds) }, (_, round) =>
    Object.keys(groups).flatMap((group) => {
      // Releases repeat these often enough. One round covers every pair.
      if (group === "hosted" && round) return [];
      // The other groups have few tests.
      const shards = ["release", "hosted"].includes(group) ? 3 : 1;
      return Array.from({ length: shards }, (_, shard) => ({
        group,
        shard: shard + 1,
        shards,
        round: round + 1,
      }));
    }),
  ).flat();
}

export const machineName = ({ group, shard, round }) =>
  `browser-result-${group}-${shard}-${round}`;

/**
 * Counts the rounds of each test, and those in which it failed. Several machines
 * can share the cases of one test. `read` returns the suite report of a machine,
 * or undefined. A machine without a usable report is in `missing`, and its tests
 * count as neither passed nor failed.
 *
 * @param {Machine[]} plan
 */
export function countResults(plan, read, commit) {
  const rounds = {};
  const missing = [];
  for (const machine of plan) {
    const report = read(machineName(machine));
    const failed = new Set((report?.failedTests ?? []).map(({ file }) => file));
    if (
      report?.sourceSha !== commit ||
      !report.files.length ||
      failed.has(null) ||
      report.passed !== (failed.size === 0)
    ) {
      missing.push(machineName(machine));
      continue;
    }
    for (const file of report.files) {
      const seen = (rounds[file] ??= {});
      seen[machine.round] ||= failed.has(file);
    }
  }
  const tests = Object.fromEntries(
    Object.entries(rounds).map(([file, seen]) => {
      const results = Object.values(seen);
      return [
        file,
        { runs: results.length, failed: results.filter(Boolean).length },
      ];
    }),
  );
  return { tests, missing };
}

export function summaryText({ tests, missing }, commit) {
  const all = Object.entries(tests).sort(([a], [b]) => (a < b ? -1 : 1));
  const failed = all.filter(([, { failed }]) => failed);
  const lines = [`Commit ${commit}.`];
  if (missing.length)
    lines.push(
      `These machines stopped before they reported: ${missing.join(", ")}.`,
    );
  lines.push(
    failed.length
      ? `Failed: ${failed.map(([file, t]) => `${file} (${t.failed} of ${t.runs})`).join(", ")}.`
      : "No test failed.",
    [
      "| Test | Runs | Failed |",
      "| --- | --- | --- |",
      ...all.map(([file, t]) => `| ${file} | ${t.runs} | ${t.failed} |`),
    ].join("\n"),
  );
  return lines.join("\n\n") + "\n";
}

const marker = (file) => `<!-- browser-test: ${file} -->`;

/**
 * The issues to open and the comments to add. Anyone can open an issue, so only
 * those of the workflow's own account count.
 */
export function issueChanges({ tests }, open, { commit, url, inventory }) {
  return Object.entries(tests)
    .filter(([, { failed }]) => failed)
    .map(([file, { runs, failed }]) => {
      const text = `Failed ${failed} of ${runs} runs on dev commit ${commit}. [Log](${url})`;
      const issue = open.find(
        ({ body, author }) =>
          author === "github-actions[bot]" && body?.includes(marker(file)),
      );
      return issue
        ? { number: issue.number, body: text }
        : {
            title: `Browser test fails: ${file}`,
            body: `${text}\n\n${
              inventory.outside.includes(file)
                ? "Releases don't run this test."
                : "Releases run this test, so it can stop one."
            }\n\n${marker(file)}`,
          };
    });
}

function openIssues() {
  // One line for each issue, so that several pages stay readable.
  return execFileSync(
    "gh",
    [
      "api",
      "--paginate",
      `repos/${repository}/issues?state=open&per_page=100`,
      "--jq",
      ".[] | select(.pull_request | not) | {number, body, author: .user.login}",
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [mode, option] = process.argv.slice(2);
  if (mode === "plan") {
    const plan = JSON.stringify(
      outsidePlan(
        groupFiles(testInventory(), process.env.TESTS),
        process.env.ROUNDS || undefined,
      ),
    );
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `machines=${plan}\n`);
    console.log(plan);
  } else if (mode === "files") {
    const files = groupFiles(testInventory(), process.env.TESTS)[option];
    assert(files?.length, "Unknown group of tests.");
    console.log(files.join(" "));
  } else if (mode === "report") {
    const { COMMIT, MACHINES, RESULTS, RUN_URL } = process.env;
    assert.match(COMMIT, /^[a-f0-9]{40}$/);
    const results = countResults(
      JSON.parse(MACHINES),
      (name) => {
        const path = ["browser", "hosted"]
          .map((kind) => join(RESULTS, name, `suite-${kind}.json`))
          .find((path) => existsSync(path));
        return path ? JSON.parse(readFileSync(path, "utf8")) : undefined;
      },
      COMMIT,
    );
    const summary = summaryText(results, COMMIT);
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    mkdirSync("test-results", { recursive: true });
    writeFileSync(
      "test-results/browser-results.json",
      JSON.stringify({ commit: COMMIT, ...results }, null, 2) + "\n",
    );
    if (option === "--issues")
      for (const { number, ...issue } of issueChanges(results, openIssues(), {
        commit: COMMIT,
        url: RUN_URL,
        inventory: testInventory(),
      }))
        console.log(
          execFileSync(
            "gh",
            [
              "api",
              `repos/${repository}/issues${number ? `/${number}/comments` : ""}`,
              "--input",
              "-",
              "--jq",
              ".html_url",
            ],
            { encoding: "utf8", input: JSON.stringify(issue) },
          ).trim(),
        );
    if (
      results.missing.length ||
      Object.values(results.tests).some(({ failed }) => failed)
    )
      process.exitCode = 1;
  } else throw Error("Choose plan, files or report.");
}
