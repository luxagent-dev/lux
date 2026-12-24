import { externalCheckResults } from "./ci-required-checks.mjs";
import { setTimeout } from "node:timers/promises";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { repository } from "../src/repository.ts";

const mode = process.argv[2] || "integration";
const budgets = JSON.parse(
  readFileSync(new URL("ci-budgets.json", import.meta.url), "utf8"),
);
assert(Object.hasOwn(budgets, mode), "Choose dev, integration, or production.");
function timingPolicy(budget) {
  const maximumSeconds =
    process.env.RUNNER_ENVIRONMENT === "self-hosted"
      ? (budget.selfHostedMaximumSeconds ?? budget.maximumSeconds)
      : budget.maximumSeconds;
  assert(Number.isFinite(maximumSeconds) && maximumSeconds > 0);
  const timingWarningUntil =
    process.env.LUX_CI_TIMING_WARNING_UNTIL ?? budget.timingWarningUntil;
  assert(
    timingWarningUntil === undefined ||
      Number.isFinite(Date.parse(timingWarningUntil)),
    "A timing exception needs a valid expiry.",
  );
  return {
    budgetSeconds: maximumSeconds,
    runnerEnvironment: process.env.RUNNER_ENVIRONMENT || "local",
    targetSeconds: budget.targetSeconds,
    timingWarningUntil: timingWarningUntil ?? null,
    timingEnforced:
      mode === "production" ||
      timingWarningUntil === undefined ||
      Date.now() >= Date.parse(timingWarningUntil),
  };
}
// The job runs on GitHub Actions or on the Mac mini's Forgejo; read the run from its own host.
const server = process.env.GITHUB_SERVER_URL || "https://github.com";
const forgejo = server !== "https://github.com";
function api(path) {
  if (!forgejo)
    return JSON.parse(
      execFileSync("gh", ["api", `repos/${repository}${path}`], {
        encoding: "utf8",
        timeout: 15000,
      }),
    );
  return JSON.parse(
    execFileSync(
      "curl",
      [
        "-fsS",
        "--max-time",
        "15",
        "-K",
        "-",
        `${server}/api/v1/repos/${repository}${path}`,
      ],
      {
        encoding: "utf8",
        timeout: 20000,
        input: `header = "Authorization: token ${process.env.GH_TOKEN}"\n`,
      },
    ),
  );
}
function workflowRun(id) {
  const run = api(`/actions/runs/${id}`);
  return forgejo ? { head_sha: run.commit_sha, created_at: run.created } : run;
}
const receipt = {
  mode,
  runId: Number(process.env.GITHUB_RUN_ID),
  ...timingPolicy(budgets[mode]),
  checkedAt: new Date(Date.now()).toISOString(),
  passed: false,
};
try {
  assert.equal(process.env.GITHUB_REPOSITORY, repository);
  assert(Number.isSafeInteger(receipt.runId) && receipt.runId > 0);
  const run = workflowRun(receipt.runId);
  assert.match(run.head_sha, /^[a-f0-9]{40}$/);
  const policyFile = api(
    `/contents/scripts/ci-budgets.json?ref=${run.head_sha}`,
  );
  assert.equal(policyFile.encoding, "base64");
  assert(
    typeof policyFile.content === "string" && policyFile.content.length < 32768,
  );
  const workflowBudgets = JSON.parse(
    Buffer.from(policyFile.content, "base64").toString(),
  );
  assert(
    Object.hasOwn(workflowBudgets, mode),
    "The running workflow has no timing policy.",
  );
  Object.assign(receipt, timingPolicy(workflowBudgets[mode]), {
    budgetPolicySha: run.head_sha,
  });
  let startedAt = run.created_at;
  let sourceSha =
    mode === "dev" ? process.env.CI_HEAD_SHA || run.head_sha : run.head_sha;
  receipt.workflowSha = run.head_sha;
  if (mode === "integration") {
    sourceSha = JSON.parse(
      readFileSync("test-results/verification.json", "utf8"),
    ).sourceSha;
    assert.match(
      sourceSha,
      /^[a-f0-9]{40}$/,
      "The checked source receipt is required.",
    );
  }
  let startSource = "workflow-request";
  let correctnessPassed = process.env.CI_VALIDATION_RESULT
    ? process.env.CI_VALIDATION_RESULT === "success"
    : null;
  // Other CI can hold the machine first, and a rerun keeps its first request
  // time. Measure from when this run got the machine; the time cannot precede
  // the request or be ahead. The wait stays in the receipt.
  if (mode !== "production" && process.env.LUX_CI_ADMITTED_AT) {
    const admitted = Date.parse(process.env.LUX_CI_ADMITTED_AT);
    assert(
      admitted >= Date.parse(startedAt) && admitted <= Date.now(),
      "The shared machine admission time is invalid.",
    );
    receipt.waitedSeconds = (admitted - Date.parse(startedAt)) / 1000;
    startedAt = new Date(admitted).toISOString();
    startSource = "machine-admission";
  }
  if (mode === "production") {
    const state = JSON.parse(readFileSync("queue-receipt.json", "utf8"));
    const release = [
      state.deployed,
      state.release,
      ...(state.entries || []).map((entry) => entry.release),
    ].find((value) => value?.owner === String(receipt.runId));
    assert(release, "The finished receipt belongs to another release.");
    startedAt = release.requestedAt;
    sourceSha = release.sha;
    startSource = release.requestTimeSource || "queue-admission";
    correctnessPassed =
      release.passed === true && release.cleanupComplete === true;
  }
  const start = Date.parse(startedAt);
  assert(
    Number.isFinite(start) && start <= Date.now(),
    "A valid original request time is required.",
  );
  // GitHub enforces its other required checks on the pull request itself; a Forgejo job cannot read them.
  if (mode === "dev" && process.env.CI_HEAD_SHA && !forgejo) {
    assert.match(process.env.CI_HEAD_SHA, /^[a-f0-9]{40}$/);
    const rules = api("/rules/branches/dev");
    for (let poll = 0; poll < 120; poll++) {
      const checks = api(
        `/commits/${process.env.CI_HEAD_SHA}/check-runs?per_page=100`,
      ).check_runs;
      receipt.externalChecks = externalCheckResults(
        rules,
        checks,
        api(`/commits/${process.env.CI_HEAD_SHA}/status`).statuses,
      );
      if (
        correctnessPassed === false ||
        receipt.externalChecks.some((check) => check.state === "failed")
      ) {
        correctnessPassed = false;
        break;
      }
      if (receipt.externalChecks.every((check) => check.state === "passed"))
        break;
      if (
        receipt.timingEnforced &&
        (Date.now() - Date.parse(startedAt)) / 1000 >= receipt.budgetSeconds
      )
        break;
      await setTimeout(1000);
    }
    if (receipt.externalChecks.some((check) => check.state !== "passed"))
      correctnessPassed = false;
  }
  const elapsedSeconds = (Date.now() - start) / 1000;
  assert(
    Number.isFinite(elapsedSeconds) && elapsedSeconds >= 0,
    "A valid original request time is required.",
  );
  Object.assign(receipt, {
    sourceSha,
    startedAt,
    startSource,
    elapsedSeconds,
    targetMet: elapsedSeconds < receipt.targetSeconds,
    correctnessPassed,
    passed:
      correctnessPassed !== false && elapsedSeconds < receipt.budgetSeconds,
  });
} catch (error) {
  receipt.error = error.message;
} finally {
  receipt.checkedAt = new Date(Date.now()).toISOString();
  mkdirSync("test-results", { recursive: true });
  writeFileSync(
    `test-results/ci-budget${mode === "production" ? "-production" : ""}.json`,
    JSON.stringify(receipt, null, 2) + "\n",
  );
  console.log(JSON.stringify(receipt));
}
const timingWarning =
  !receipt.timingEnforced &&
  !receipt.error &&
  receipt.correctnessPassed === true;
assert(
  receipt.passed || timingWarning,
  receipt.error ||
    `${mode} exceeded its time budget or did not pass validation.`,
);
if (!receipt.passed && timingWarning)
  console.warn(
    `Timing budget missed; all required validation passed. Exception expires ${receipt.timingWarningUntil}.`,
  );
