// Risks: ordinary PR CI receives the test key, an untrusted ref runs with it,
// cancellation loses cleanup, concurrent probes spend twice, or receipts vanish.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";

test("paid access qualification is manual, scoped and retains cleanup receipts", async () => {
  const workflow = parse(
    await readFile(".github/workflows/access-verification.yml", "utf8"),
  );
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.deepEqual(
    workflow.on.workflow_dispatch.inputs.allowance_cents.options,
    ["25", "50", "100"],
  );
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  assert.equal(workflow.permissions.contents, "read");
  assert.equal(workflow.permissions["pull-requests"], "read");
  const job = workflow.jobs.verify;
  assert.equal(job["timeout-minutes"], 12);
  assert.equal(job.env, undefined);
  const steps = job.steps;
  const validation = steps.findIndex(
    (s: any) => s.name === "Check the selected commit",
  );
  const checkout = steps.findIndex((s: any) =>
    s.uses?.startsWith("actions/checkout@"),
  );
  assert(validation >= 0 && validation < checkout);
  assert.match(steps[validation].run, /head\.sha === ref/);
  assert.match(steps[validation].run, /head\.repo\.full_name === repository/);
  const privileged = steps.filter((s: any) => s.env?.OPENAI_API_KEY);
  assert.deepEqual(
    privileged.map((s: any) => s.name),
    ["Run the qualification", "Recover pending cleanup"],
  );
  assert.equal(privileged[1].if, "always()");
  assert.match(privileged[1].run, /--cleanup/);
  const receipt = steps.find((s: any) =>
    s.uses?.startsWith("actions/upload-artifact@"),
  );
  assert.equal(receipt.if, "always()");
  assert.deepEqual(receipt.with.path.trim().split("\n"), [
    "test-results/vault-provider.json",
    "test-results/file-provider.json",
    "test-results/cli-evaluation.json",
  ]);
});
