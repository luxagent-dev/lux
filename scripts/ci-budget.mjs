import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const run = JSON.parse(
  execFileSync(
    "gh",
    [
      "api",
      `repos/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
    ],
    { encoding: "utf8" },
  ),
);
const elapsedSeconds = (Date.now() - Date.parse(run.created_at)) / 1000;
const receipt = {
  runId: run.id,
  sourceSha: run.head_sha,
  createdAt: run.created_at,
  checkedAt: new Date().toISOString(),
  elapsedSeconds,
  budgetSeconds: 600,
  passed: elapsedSeconds < 600,
};
mkdirSync("test-results", { recursive: true });
writeFileSync(
  "test-results/ci-budget.json",
  JSON.stringify(receipt, null, 2) + "\n",
);
console.log(JSON.stringify(receipt));
assert(
  receipt.passed,
  "CI exceeded the ten-minute limit, including waiting and setup.",
);
