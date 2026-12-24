// Failures: a job timeout replaces the end-to-end budget; queue waits disappear
// from the report, or fail a pull request that did nothing wrong; rerunning a
// check can never pass; a release retry resets the clock; late healthy releases become failed queue leases;
// wrong-owner or missing receipts are accepted; failed validation looks healthy.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Queue, emptyState } from "../scripts/queue-core.mjs";

test("CI budgets measure waiting through completion and retain failed receipts", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-ci-budget-"));
  const hook = join(root, "provider.mjs");
  const now = Date.parse("2026-11-28T15:00:00Z");
  const policy = JSON.parse(await readFile("scripts/ci-budgets.json", "utf8"));
  await writeFile(
    hook,
    `import {createRequire,syncBuiltinESMExports} from 'node:module';const child=createRequire(import.meta.url)('node:child_process');Date.now=()=>${now};child.execFileSync=(cmd,args)=>JSON.stringify(args[1].includes('/contents/scripts/ci-budgets.json?ref=') ? {encoding:'base64',content:Buffer.from(JSON.stringify(${JSON.stringify(policy)})).toString('base64')} : args[1].includes('/rules/branches/') ? [{type:'required_status_checks',parameters:{required_status_checks:[{context:'test',integration_id:15368},{context:'security',integration_id:46505}]}}] : args[1].includes('/check-runs') ? {check_runs:[{name:'security',app:{id:46505},status:'completed',conclusion:'success'}]} : {id:123,head_sha:'a'.repeat(40),created_at:process.env.START});syncBuiltinESMExports();`,
  );
  await mkdir(join(root, "test-results"));
  await writeFile(
    join(root, "test-results/verification.json"),
    JSON.stringify({ sourceSha: "b".repeat(40) }),
  );
  try {
    for (const [mode, limit, runnerEnvironment] of [
      ["dev", 120, "github-hosted"],
      ["integration", 240, "github-hosted"],
      ["production", 600, "github-hosted"],
      ["dev", 240, "self-hosted"],
      ["integration", 1200, "self-hosted"],
      ["production", 1500, "self-hosted"],
    ] as const)
      for (const elapsed of [limit - 1, limit + 1]) {
        const start = new Date(now - elapsed * 1000).toISOString();
        const state = {
          deployed: {
            owner: "123",
            sha: "a".repeat(40),
            requestedAt: start,
            requestTimeSource: "release-request",
            passed: true,
            cleanupComplete: true,
          },
        };
        await writeFile(
          join(root, "queue-receipt.json"),
          JSON.stringify(state),
        );
        let passed = true;
        try {
          await promisify(execFile)(
            process.execPath,
            ["--import", hook, resolve("scripts/ci-budget.mjs"), mode],
            {
              cwd: root,
              env: {
                ...process.env,
                GITHUB_REPOSITORY: "luxagent-dev/lux",
                GITHUB_RUN_ID: "123",
                RUNNER_ENVIRONMENT: runnerEnvironment,
                CI_HEAD_SHA: "a".repeat(40),
                LUX_CI_TIMING_WARNING_UNTIL: new Date(now - 1).toISOString(),
                START: start,
              },
              timeout: 10000,
            },
          );
        } catch {
          passed = false;
        }
        assert.equal(passed, elapsed < limit);
        const receipt = JSON.parse(
          await readFile(
            join(
              root,
              "test-results",
              `ci-budget${mode === "production" ? "-production" : ""}.json`,
            ),
            "utf8",
          ),
        );
        assert.equal(receipt.elapsedSeconds, elapsed);
        assert.equal(receipt.budgetSeconds, limit);
        assert.equal(
          receipt.sourceSha,
          (mode === "integration" ? "b" : "a").repeat(40),
        );
        assert.equal(receipt.workflowSha, "a".repeat(40));
        assert.equal(receipt.passed, passed);
        assert.equal(state.deployed.passed, true);
      }
    for (const [mode, elapsed] of [
      ["dev", 131],
      ["integration", 604],
    ] as const) {
      for (const valid of [true, false]) {
        let succeeded = true;
        try {
          await promisify(execFile)(
            process.execPath,
            ["--import", hook, resolve("scripts/ci-budget.mjs"), mode],
            {
              cwd: root,
              env: {
                ...process.env,
                RUNNER_ENVIRONMENT: "github-hosted",
                GITHUB_REPOSITORY: "luxagent-dev/lux",
                GITHUB_RUN_ID: "123",
                CI_HEAD_SHA: "a".repeat(40),
                LUX_CI_TIMING_WARNING_UNTIL: new Date(
                  now + 60000,
                ).toISOString(),
                CI_VALIDATION_RESULT: valid ? "success" : "failure",
                START: new Date(now - elapsed * 1000).toISOString(),
              },
              timeout: 10000,
            },
          );
        } catch {
          succeeded = false;
        }
        assert.equal(
          succeeded,
          valid,
          `${mode}: a timing warning cannot hide failed validation`,
        );
        const receipt = JSON.parse(
          await readFile(join(root, "test-results/ci-budget.json"), "utf8"),
        );
        assert.equal(
          receipt.passed,
          false,
          "The timing miss must remain recorded",
        );
        assert.equal(receipt.correctnessPassed, valid);
        assert.equal(receipt.timingEnforced, false);
      }
    }
    // A pull request check asked for an hour ago, either in a line or on its
    // first attempt, is measured from when a machine started it.
    for (const [worked, succeeds] of [
      [60, true],
      [241, false],
    ] as const) {
      const check = promisify(execFile)(
        process.execPath,
        ["--import", hook, resolve("scripts/ci-budget.mjs"), "dev"],
        {
          cwd: root,
          env: {
            ...process.env,
            RUNNER_ENVIRONMENT: "self-hosted",
            GITHUB_REPOSITORY: "luxagent-dev/lux",
            GITHUB_RUN_ID: "123",
            CI_HEAD_SHA: "a".repeat(40),
            CI_VALIDATION_RESULT: "success",
            LUX_CI_ADMITTED_AT: new Date(now - worked * 1000).toISOString(),
            START: new Date(now - 3600_000).toISOString(),
          },
          timeout: 10000,
        },
      );
      if (succeeds) await check;
      else await assert.rejects(check);
      const receipt = JSON.parse(
        await readFile(join(root, "test-results/ci-budget.json"), "utf8"),
      );
      assert.equal(receipt.elapsedSeconds, worked);
      assert.equal(receipt.waitedSeconds, 3600 - worked);
    }
    // A development exception cannot relax the production release deadline.
    await assert.rejects(
      promisify(execFile)(
        process.execPath,
        ["--import", hook, resolve("scripts/ci-budget.mjs"), "production"],
        {
          cwd: root,
          env: {
            ...process.env,
            RUNNER_ENVIRONMENT: "github-hosted",
            GITHUB_REPOSITORY: "luxagent-dev/lux",
            GITHUB_RUN_ID: "123",
            CI_HEAD_SHA: "a".repeat(40),
            LUX_CI_TIMING_WARNING_UNTIL: new Date(now + 60000).toISOString(),
            START: new Date(now - 1201000).toISOString(),
          },
          timeout: 10000,
        },
      ),
    );
    assert.equal(
      JSON.parse(
        await readFile(
          join(root, "test-results/ci-budget-production.json"),
          "utf8",
        ),
      ).timingEnforced,
      true,
    );
    for (const override of [
      { owner: "other" },
      { requestedAt: undefined },
      { passed: false },
    ]) {
      await writeFile(
        join(root, "queue-receipt.json"),
        JSON.stringify({
          deployed: {
            owner: "123",
            sha: "a".repeat(40),
            requestedAt: new Date(now - 1000).toISOString(),
            passed: true,
            cleanupComplete: true,
            ...override,
          },
        }),
      );
      await assert.rejects(
        promisify(execFile)(
          process.execPath,
          ["--import", hook, resolve("scripts/ci-budget.mjs"), "production"],
          {
            cwd: root,
            env: {
              ...process.env,
              GITHUB_REPOSITORY: "luxagent-dev/lux",
              GITHUB_RUN_ID: "123",
              CI_HEAD_SHA: "a".repeat(40),
              START: new Date(now - 1000).toISOString(),
            },
            timeout: 10000,
          },
        ),
      );
    }
    // A clean failed release moves into queue history; its failure must retain
    // its source and original elapsed time rather than look like another owner.
    const failedStart = new Date(now - 1000).toISOString();
    await writeFile(
      join(root, "queue-receipt.json"),
      JSON.stringify({
        deployed: { owner: "older-release" },
        release: null,
        entries: [
          {
            release: {
              owner: "123",
              sha: "c".repeat(40),
              requestedAt: failedStart,
              requestTimeSource: "release-request",
              passed: false,
              cleanupComplete: true,
            },
          },
        ],
      }),
    );
    await assert.rejects(
      promisify(execFile)(
        process.execPath,
        ["--import", hook, resolve("scripts/ci-budget.mjs"), "production"],
        {
          cwd: root,
          env: {
            ...process.env,
            GITHUB_REPOSITORY: "luxagent-dev/lux",
            GITHUB_RUN_ID: "123",
            START: failedStart,
          },
          timeout: 10000,
        },
      ),
    );
    const failed = JSON.parse(
      await readFile(
        join(root, "test-results/ci-budget-production.json"),
        "utf8",
      ),
    );
    assert.equal(failed.sourceSha, "c".repeat(40));
    assert.equal(failed.elapsedSeconds, 1);
    assert.equal(failed.correctnessPassed, false);
    assert.equal(failed.passed, false);
    assert.equal(Object.hasOwn(failed, "error"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("queue admission retains the first release request across repeated events", async () => {
  const state = emptyState();
  const cloud = {
    pull: async () => ({
      state: "open",
      draft: false,
      base: "main",
      repository: "luxagent-dev/lux",
      head: "head",
      files: [],
    }),
    save: async () => {},
    status: async () => {},
  };
  const queue = new Queue(cloud, state);
  const requestedAt = "2026-01-01T00:00:00.000Z";
  const first = await queue.submit(1, { requestedAt });
  assert.equal(first.requestedAt, requestedAt);
  assert.equal(
    (await queue.submit(1, { requestedAt: "2026-02-01T00:00:00.000Z" }))
      .requestedAt,
    requestedAt,
  );
  for (const invalid of ["invalid", "2999-01-01T00:00:00.000Z"])
    await assert.rejects(queue.submit(2, { requestedAt: invalid }));
  first.phase = "merged";
  first.candidate = { sha: "source", tree: "tree", head: "head", base: "base" };
  first.mainSha = "main";
  first.integrationRunId = 10;
  const release = await queue.selectRelease("123");
  assert.equal(release?.requestedAt, requestedAt);
});

// A changed topology is measured against the policy belonging to the workflow
// that actually ran, rather than a future policy in its proposed source tree.
test("the exact workflow revision owns its timing policy during an upgrade", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-workflow-budget-"));
  try {
    await mkdir(join(root, "test-results"));
    await writeFile(
      join(root, "test-results/verification.json"),
      JSON.stringify({ sourceSha: "b".repeat(40) }),
    );
    const now = Date.parse("2026-12-01T21:00:00Z");
    const hook = join(root, "provider.mjs");
    await writeFile(
      hook,
      `import{createRequire,syncBuiltinESMExports}from'node:module';const c=createRequire(import.meta.url)('node:child_process');Date.now=()=>${now};c.execFileSync=(cmd,args)=>JSON.stringify(args[1].includes('/contents/')?{encoding:'base64',content:Buffer.from(JSON.stringify({integration:{targetSeconds:300,maximumSeconds:Number(process.env.WORKFLOW_LIMIT)}})).toString('base64')}:{id:123,head_sha:'a'.repeat(40),created_at:new Date(${now}-400000).toISOString()});syncBuiltinESMExports();`,
    );
    const run = (limit: string) =>
      promisify(execFile)(
        process.execPath,
        ["--import", hook, resolve("scripts/ci-budget.mjs"), "integration"],
        {
          cwd: root,
          env: {
            ...process.env,
            GITHUB_REPOSITORY: "luxagent-dev/lux",
            GITHUB_RUN_ID: "123",
            CI_VALIDATION_RESULT: "success",
            WORKFLOW_LIMIT: limit,
          },
          timeout: 10000,
        },
      );
    await run("600");
    const receipt = JSON.parse(
      await readFile(join(root, "test-results/ci-budget.json"), "utf8"),
    );
    assert.equal(receipt.budgetSeconds, 600);
    assert.equal(receipt.budgetPolicySha, "a".repeat(40));
    await assert.rejects(run("240"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Failures: time spent waiting while another project's CI holds the shared
// machine fails a healthy release; a forged admission time before the run or in
// the future shrinks the measured time.
test("time spent waiting for the shared CI machine is not charged to the release", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-machine-budget-"));
  try {
    await mkdir(join(root, "test-results"));
    await writeFile(
      join(root, "test-results/verification.json"),
      JSON.stringify({ sourceSha: "b".repeat(40) }),
    );
    const now = Date.parse("2026-12-01T21:00:00Z");
    const hook = join(root, "provider.mjs");
    await writeFile(
      hook,
      `import{createRequire,syncBuiltinESMExports}from'node:module';const c=createRequire(import.meta.url)('node:child_process');Date.now=()=>${now};c.execFileSync=(cmd,args)=>JSON.stringify(args[1].includes('/contents/')?{encoding:'base64',content:Buffer.from(JSON.stringify({integration:{targetSeconds:120,maximumSeconds:240}})).toString('base64')}:{id:123,head_sha:'a'.repeat(40),created_at:new Date(${now}-3600000).toISOString()});syncBuiltinESMExports();`,
    );
    const run = (admittedAt?: string) =>
      promisify(execFile)(
        process.execPath,
        ["--import", hook, resolve("scripts/ci-budget.mjs"), "integration"],
        {
          cwd: root,
          env: {
            ...process.env,
            GITHUB_REPOSITORY: "luxagent-dev/lux",
            GITHUB_RUN_ID: "123",
            CI_VALIDATION_RESULT: "success",
            LUX_CI_ADMITTED_AT: admittedAt ?? "",
          },
          timeout: 10000,
        },
      );
    const receipt = async () =>
      JSON.parse(
        await readFile(join(root, "test-results/ci-budget.json"), "utf8"),
      );
    await run(new Date(now - 200000).toISOString());
    const admitted = await receipt();
    assert.equal(admitted.elapsedSeconds, 200);
    assert.equal(admitted.startSource, "machine-admission");
    assert.equal(admitted.passed, true);
    // Without admission, the hour in the queue counts, as before.
    await assert.rejects(run());
    assert.equal((await receipt()).startSource, "workflow-request");
    for (const forged of [
      new Date(now - 7200000).toISOString(),
      new Date(now + 1000).toISOString(),
      "soon",
    ]) {
      await assert.rejects(run(forged));
      assert.match((await receipt()).error, /admission time/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
