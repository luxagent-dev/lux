import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  rmSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { dependencyPlan, testInventory } from "./ci-plan.mjs";

// Stop stuck tests at the check's own limit, so a busy machine can't fail tests
// that still have time left.
const { dev } = JSON.parse(
  readFileSync(new URL("ci-budgets.json", import.meta.url), "utf8"),
);
const limitSeconds =
  process.env.RUNNER_ENVIRONMENT === "self-hosted"
    ? dev.selfHostedMaximumSeconds
    : dev.maximumSeconds;
const coverage = "test-results/coverage/lcov.info";
const summary = process.env.GITHUB_STEP_SUMMARY;
rmSync(coverage, { force: true });
const started = performance.now();
const receipt = { state: "planning", sourceSha: null, base: null, files: [] };
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();
try {
  assert.equal(process.argv[2], "--base", "Supply --base and an exact commit.");
  receipt.base = process.argv[3];
  assert.match(receipt.base || "", /^[a-f0-9]{40}$/);
  receipt.sourceSha = git("rev-parse", "HEAD");
  git("merge-base", "--is-ancestor", receipt.base, receipt.sourceSha);
  git("diff", "--exit-code", "HEAD");
  const changed = git(
    "diff",
    "--no-renames",
    "--name-only",
    "-z",
    receipt.base,
    receipt.sourceSha,
  )
    .split("\0")
    .filter(Boolean);
  const plan = dependencyPlan({ changed });
  const inventory = testInventory();
  assert(inventory.feedback.length, "The fast feedback inventory is empty.");
  assert(
    inventory.feedback.every((file) => inventory.unit.includes(file)),
    "Fast feedback must use the existing unit inventory.",
  );
  const feedback = new Set(inventory.feedback);
  const files = plan.unit.filter((file) => feedback.has(file));
  const deferredFiles = plan.unit.filter((file) => !feedback.has(file));
  Object.assign(receipt, {
    files,
    deferredFiles,
    full: plan.full,
    reason: plan.reason,
  });
  // planning -> unchanged, or running -> passed/failed. Every error is failed;
  // this PR feedback receipt can never authorize the full production gate.
  receipt.state = files.length
    ? "running"
    : deferredFiles.length
      ? "deferred"
      : "unchanged";
  if (files.length) {
    // The suite starts Bun's test runner itself, beside a few Node-only files.
    const result = spawnSync(
      "node",
      [
        fileURLToPath(new URL("test-suite.mjs", import.meta.url)),
        "unit",
        // The mini shares its CPU with other jobs.
        process.env.RUNNER_ENVIRONMENT === "github-hosted"
          ? "--concurrency=5"
          : "--concurrency=3",
        ...files,
      ],
      {
        env: {
          ...process.env,
          GITHUB_STEP_SUMMARY: undefined,
          LUX_FEEDBACK_COVERAGE: "1",
        },
        stdio: "inherit",
        timeout: limitSeconds * 1000,
      },
    );
    assert.notEqual(
      result.error?.code,
      "ETIMEDOUT",
      `The tests did not finish in ${limitSeconds} seconds and were stopped.`,
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, "Affected PR tests failed.");
    receipt.state = "passed";
  }
} catch (error) {
  receipt.state = "failed";
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (summary) {
    try {
      const report = existsSync(coverage) ? readFileSync(coverage, "utf8") : "";
      const total = (field) =>
        [...report.matchAll(new RegExp("^" + field + ":(\\d+)", "gm"))].reduce(
          (sum, match) => sum + Number(match[1]),
          0,
        );
      const lines = total("LF");
      const hits = total("LH");
      const result = lines
        ? `${hits} of ${lines} lines covered (${((100 * hits) / lines).toFixed(1)}%). Download lcov.info from the ci-feedback artifact.`
        : "No line coverage data.";
      appendFileSync(
        summary,
        `### Affected Bun tests (${receipt.state})\n\n${result} Only files loaded by these tests count. Node and browser tests are excluded.\n`,
      );
    } catch (error) {
      console.warn("Could not summarize coverage", error);
    }
  }
  mkdirSync("test-results", { recursive: true });
  writeFileSync(
    "test-results/ci-feedback.json",
    JSON.stringify(
      { ...receipt, elapsedMs: performance.now() - started },
      null,
      2,
    ) + "\n",
  );
}
