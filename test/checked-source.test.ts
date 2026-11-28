// Failure cases: GitHub reports the workflow commit instead of the checkout;
// a local run without a CI source must not claim a checked release identity.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkedSourceSha } from "../scripts/checked-source.mjs";

test("checked worker identity comes from the checkout, not the workflow ref", () => {
  const before = process.env.GITHUB_SHA;
  try {
    process.env.GITHUB_SHA = "0".repeat(40);
    assert.equal(
      checkedSourceSha(),
      execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    );
    delete process.env.GITHUB_SHA;
    assert.equal(checkedSourceSha(), null);
  } finally {
    if (before === undefined) delete process.env.GITHUB_SHA;
    else process.env.GITHUB_SHA = before;
  }
});

// Run the actual suite command with a workflow SHA different from its checkout.
test("suite evidence identifies the checked candidate and retains the workflow SHA", () => {
  const root = mkdtempSync(join(tmpdir(), "lux-suite-source-"));
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_SHA: "0".repeat(40) };
  delete env.LUX_TEST_DATABASE_URL;
  delete env.NODE_TEST_CONTEXT;
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet");
    git(
      "-c",
      "user.name=CI",
      "-c",
      "user.email=ci@example.test",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "Candidate",
    );
    mkdirSync(join(root, "test"));
    writeFileSync(
      join(root, "test/source.test.ts"),
      "import test from 'node:test';test('candidate fixture',()=>{});",
    );
    execFileSync(
      process.execPath,
      [resolve("scripts/test-suite.mjs"), "unit", "test/source.test.ts"],
      { cwd: root, env, stdio: "pipe", timeout: 10000 },
    );
    const receipt = JSON.parse(
      readFileSync(join(root, "test-results/suite-unit.json"), "utf8"),
    );
    assert.equal(receipt.passed, true);
    assert.equal(receipt.sourceSha, git("rev-parse", "HEAD"));
    assert.equal(receipt.workflowSha, env.GITHUB_SHA);
    assert.notEqual(receipt.sourceSha, receipt.workflowSha);
    const timings = JSON.parse(
      readFileSync(join(root, "test-results/durations-unit.json"), "utf8"),
    );
    assert.equal(timings.sourceSha, receipt.sourceSha);
    assert.equal(timings.workflowSha, receipt.workflowSha);
    assert(
      timings.files.some(
        (file: { file: string; passed: boolean }) =>
          file.file === "test/source.test.ts" && file.passed,
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
