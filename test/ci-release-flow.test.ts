// Failure cases: releases wait for an artificial batch, lose the controller
// wakeup, or attempt the retired deployment path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { configuredPartitionCounts } from "../scripts/ci-partitions.mjs";

test("the workflow matrix and receipt contract require the same complete partition count", async () => {
  const workflow = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  const counts = configuredPartitionCounts(
    workflow.env?.LUX_CI_PARTITION_COUNTS,
  );
  assert.equal(counts.unit, 6);
  assert.equal(workflow.env.LUX_CI_UI_SCOPE, "candidate");
  assert(
    workflow.jobs.gate.steps.some(
      (step: any) => step.uses === "./.github/actions/dependencies",
    ),
  );
  for (const name of ["unit", "browser", "hosted"]) {
    assert.equal(
      workflow.jobs[name].strategy.matrix.shard.length,
      counts[name],
    );
    assert.equal(Number(workflow.jobs[name].env.LUX_TEST_SHARDS), counts[name]);
  }
});

test("release selection proceeds immediately and completion wakes the controller", async () => {
  const policy = JSON.parse(await readFile("queue-policy.json", "utf8"));
  assert.equal(policy.releaseCollectionSeconds, undefined);
  const release = parse(
    await readFile(".github/workflows/queue-release.yml", "utf8"),
  );
  assert.equal(release.jobs.collect, undefined);
  assert.equal(release.jobs.select.needs, undefined);
  assert.match(release.jobs.select.if, /QUEUE_ENABLED/);
  const controller = parse(
    await readFile(".github/workflows/queue.yml", "utf8"),
  );
  assert(
    controller.on.workflow_run.workflows.includes("Queued production release"),
  );
  await assert.rejects(readFile(".github/workflows/release.yml"), {
    code: "ENOENT",
  });
});

// Independent checks may overlap the build, but only one unit shard may use
// the shared VM during it. Artifact consumers still wait for their producers.
test("validation waits for its artifacts without starving builds or omitting receipts", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  for (const name of ["browser", "contracts"])
    assert.deepEqual(jobs[name].needs, ["prepare"]);
  for (const name of ["unit", "security"])
    assert.equal(jobs[name].needs, undefined);
  assert.equal(jobs.unit.strategy["max-parallel"], 1);
  for (const name of ["prepare", "unit", "security"])
    assert(jobs.gate.needs.includes(name));
  assert.deepEqual(jobs.images.needs, ["prepare"]);
  assert.deepEqual(jobs.test.needs, ["prepare", "images"]);
  assert.deepEqual(jobs.hosted.needs, ["prepare"]);
  assert.equal(jobs.hosted.env.LUX_CI_WAIT_FOR_BUILD, "true");
  assert.deepEqual(jobs.local.needs, ["prepare", "images"]);
  assert.equal(jobs.local.env.LUX_CI_WAIT_FOR_BUILD, "true");
  assert.equal(jobs.local.env.LUX_CI_WAIT_FOR_WORKER, "true");
  assert.equal(jobs.local.env.LUX_CI_PRODUCTION_BUILD, "true");
  assert.equal(
    parse(await readFile(".github/workflows/queue-integration.yml", "utf8")).env
      .LUX_CI_SHARED_BROWSER_BUILD,
    "true",
  );
  for (const name of ["browser", "contracts"]) {
    assert(
      jobs[name].steps.some((step: any) =>
        step.run?.includes("restore-browser"),
      ),
    );
    assert(
      !jobs[name].steps.some((step: any) =>
        step.run?.includes("bun run build:local"),
      ),
    );
  }
  for (const name of [
    "unit",
    "browser",
    "contracts",
    "images",
    "security",
    "hosted",
    "test",
    "local",
  ]) {
    const steps = jobs[name].steps;
    assert.equal(steps[0].name, "Validate the candidate identity");
    assert(
      steps.some(
        (step: any) =>
          step.run?.includes("ci-partitions.mjs receipt") &&
          step.if === "always()",
      ),
    );
    assert(
      steps.some(
        (step: any) =>
          step.with?.name?.startsWith("queue-validation-") &&
          step.if === "always()",
      ),
    );
  }
  assert(jobs.browser.steps.some((step: any) => step.with?.mode === "browser"));
  assert(
    !jobs.browser.steps.some((step: any) =>
      step.run?.includes("scripts/local.ts"),
    ),
  );
});
