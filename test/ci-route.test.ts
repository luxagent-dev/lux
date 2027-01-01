// A runner override must not move PR checks onto a queue machine. Only a
// main push should verify and store a queue receipt.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { ciCommands } from "../scripts/mini-backup.mjs";

const check = parse(readFileSync(".github/workflows/check.yml", "utf8"));
const size = parse(readFileSync(".github/workflows/size.yml", "utf8"));

test("pull request jobs use hosted Ubuntu and read only what they need", () => {
  assert.deepEqual(check.on, {
    pull_request: { branches: ["dev", "main"] },
    push: { branches: ["main"] },
  });
  assert.deepEqual(size.on, { pull_request: { branches: ["dev"] } });
  assert.deepEqual(Object.keys(check.jobs).sort(), [
    "pages",
    "receipt",
    "test",
    "validation",
  ]);
  assert.deepEqual(Object.keys(size.jobs), ["size"]);
  assert.equal(check.jobs.validation.if, "github.event_name == 'pull_request'");
  const contents = { contents: "read" };
  for (const [workflow, name, permissions] of [
    [
      check,
      "validation",
      { ...contents, actions: "read", checks: "read", statuses: "read" },
    ],
    [check, "pages", contents],
    [check, "test", {}],
    [size, "size", contents],
  ] as const) {
    const job = workflow.jobs[name];
    assert.equal(job["runs-on"], "ubuntu-24.04", name);
    assert.deepEqual(
      job.permissions ?? workflow.permissions,
      permissions,
      name,
    );
    assert.equal(job.environment, undefined, name);
    for (const step of job.steps) {
      if (step.uses === "./.github/actions/store")
        assert.equal(name, "validation");
      if (step.uses?.startsWith("actions/checkout@"))
        assert.equal(step.with["persist-credentials"], false, name);
    }
  }
});

test("dev feedback goes to the workflow host even when validation fails", () => {
  const reports = check.jobs.validation.steps.filter(
    (step: { uses?: string }) =>
      step.uses === "./.github/actions/store" ||
      step.uses?.startsWith("actions/upload-artifact@"),
  );
  assert.equal(reports.length, 2);
  const [backup, hosted] = reports;
  assert.equal(backup.uses, "./.github/actions/store");
  assert.equal(hosted.uses, "actions/upload-artifact@v4");
  const dev = "always() && github.event.pull_request.base.ref == 'dev'";
  assert.equal(
    backup.if,
    `${dev} && github.server_url != 'https://github.com'`,
  );
  assert.equal(
    hosted.if,
    `${dev} && github.server_url == 'https://github.com'`,
  );
  for (const step of reports) {
    assert.equal(step["continue-on-error"], true);
    assert.deepEqual(step.with, {
      name: "ci-feedback-${{ github.run_id }}-${{ github.run_attempt }}",
      path: [
        "test-results/ci-budget.json",
        "test-results/ci-feedback.json",
        "test-results/suite-unit.json",
        "test-results/failures-unit.json",
        "test-results/coverage/lcov.info",
        "",
      ].join("\n"),
      "retention-days": 14,
    });
  }
});

test("only main pushes use the queue runner and publish a receipt", () => {
  const { receipt } = check.jobs;
  assert.equal(receipt.if, "github.event_name == 'push'");
  assert.equal(
    receipt["runs-on"],
    "${{ github.server_url == 'https://github.com' && (vars.LUX_QUEUE_RUNNER || 'lux-mini-control') || 'ubuntu-24.04' }}",
  );
  assert.deepEqual(receipt.permissions, { contents: "read", actions: "read" });
  const [verify, store] = receipt.steps.slice(-2);
  assert.equal(verify.run, "node scripts/queue-verify.mjs");
  assert.equal(store.uses, "./.github/actions/store");
  assert.deepEqual(store.with, {
    name: "queue-main-${{ github.sha }}",
    path: "queue-main-receipt.json",
    "retention-days": 30,
  });
});

test("the backup still selects every PR command from the workflow", () => {
  const base = "a".repeat(40);
  assert.deepEqual(ciCommands(process.cwd(), base), [
    ["bun", ["run", "lint"]],
    ["bun", ["run", "format:check"]],
    ["bun", ["run", "check"]],
    ["node", ["scripts/ci-feedback.mjs", "--base", base]],
    ["node", ["scripts/ci-pages.mjs", "--base", base]],
  ]);
});
