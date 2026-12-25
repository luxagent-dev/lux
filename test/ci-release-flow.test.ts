// Failure cases: releases wait for an artificial batch, lose the controller
// wakeup, or attempt the retired deployment path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import {
  configuredPartitionCounts,
  partitionPlan,
} from "../scripts/ci-partitions.mjs";

test("the workflow matrix and receipt contract require the same complete partition count", async () => {
  const workflow = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  const counts = configuredPartitionCounts(
    workflow.env?.LUX_CI_PARTITION_COUNTS,
  );
  assert.equal(workflow.env.LUX_CI_UI_SCOPE, "candidate");
  assert(
    workflow.jobs.gate.steps.some(
      (step: any) => step.uses === "./.github/actions/dependencies",
    ),
  );
  for (const [suite, job] of [
    ["unit", "unit"],
    ["browser", "checks"],
    ["hosted", "services"],
  ] as const)
    assert.equal(Number(workflow.jobs[job].env.LUX_TEST_SHARDS), counts[suite]);
  // Exactly one job must write the receipt for every planned partition.
  const receipts = Object.values<any>(workflow.jobs).flatMap(
    ({ steps, strategy }) =>
      steps.flatMap(({ run = "" }: any) => {
        const [, names] = /ci-partitions\.mjs receipt (.+)/.exec(run) ?? [];
        return (names ? (strategy?.matrix.shard ?? [1]) : []).flatMap(
          (shard: number) =>
            names!
              .replace("${{ matrix.shard }}", String(shard))
              .match(/\w+ \d+/g)!
              .map((name: string) => name.replace(" ", "/")),
        );
      }),
  );
  const plan = partitionPlan(
    {
      unit: ["test/a.test.ts", "test/d.test.ts"],
      browser: ["test/b.ts"],
      hosted: ["test/c.ts"],
    },
    counts,
  );
  assert.deepEqual(
    receipts.sort(),
    plan.map(({ suite, shard }) => `${suite}/${shard}`).sort(),
  );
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

// Independent checks may overlap the build. Artifact consumers still wait for their producers.
test("validation waits for its artifacts without starving builds or omitting receipts", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  // Waiting jobs fill the three validation runners. Artifact producers must use
  // others. The build reads release credentials, so it cannot share a runner with
  // pull request code or with the queue controller. They wait only for the
  // shared machine, which L9 CI also uses, and then start together.
  for (const name of ["prepare", "images", "unit", "checks", "services"])
    assert.equal(jobs[name].needs, "admit");
  assert.equal(jobs.admit.needs, undefined);
  assert(
    jobs.admit.steps.some(
      (step: any) => step.run === "bash scripts/ci-shared-machine.sh",
    ),
  );
  const budget = jobs.gate.steps.find(
    (step: any) => step.run === "node scripts/ci-budget.mjs",
  );
  assert.equal(
    budget.env.LUX_CI_ADMITTED_AT,
    "${{ needs.admit.outputs.admitted_at }}",
  );
  assert.match(jobs.prepare["runs-on"], /LUX_APP_BUILD_RUNNER/);
  assert.match(jobs.images["runs-on"], /LUX_BUILD_RUNNER/);
  assert.equal(jobs.services.env.LUX_CI_WAIT_FOR_BUILD, "true");
  assert.equal(jobs.services.env.LUX_CI_WAIT_FOR_WORKER, "true");
  assert.equal(jobs.services.env.LUX_CI_PRODUCTION_BUILD, "true");
  assert.equal(
    parse(await readFile(".github/workflows/queue-integration.yml", "utf8")).env
      .LUX_CI_SHARED_BROWSER_BUILD,
    "true",
  );
  const commands = jobs.checks.steps.map((step: any) => step.run || "");
  const ready = commands.indexOf(
    "node scripts/ci-production-build.mjs restore",
  );
  assert(
    commands.indexOf("node scripts/ci-artifact.mjs app") < ready &&
      ready < commands.findIndex((run: string) => run.includes("ci:browser")),
  );
  for (const name of ["prepare", "unit", "checks", "images", "services"]) {
    const steps = jobs[name].steps;
    assert.equal(steps[0].name, "Validate the candidate identity");
    assert(
      steps.some(
        (step: any) =>
          step.run?.includes("ci-partitions.mjs receipt") &&
          step.if === "always()",
      ),
    );
    // Unit tests run on a machine without the store, so the gate reads their
    // receipt from the job's output.
    if (name !== "unit")
      assert(
        steps.some(
          (step: any) =>
            step.with?.name?.startsWith("queue-validation-") &&
            step.if === "always()",
        ),
      );
  }
  assert(
    jobs.unit.steps.some(
      (step: any) =>
        step.id === "receipt" &&
        step.run ===
          "node scripts/ci-partitions.mjs receipt unit ${{ matrix.shard }}" &&
        step.if === "always()",
    ),
  );
  // Every shard needs its own output; shards that share one overwrite each other.
  assert.deepEqual(
    jobs.unit.outputs,
    Object.fromEntries(
      jobs.unit.strategy.matrix.shard.map((shard: number) => [
        `unit-${shard}`,
        `\${{ steps.receipt.outputs.unit-${shard} }}`,
      ]),
    ),
  );
  assert.equal(
    jobs.gate.steps.find(
      (step: any) => step.run === "node scripts/ci-partitions.mjs verify",
    ).env.CI_JOB_RECEIPTS,
    "${{ toJSON(needs.unit.outputs) }}",
  );
  for (const check of ["lint", "format:check", "check", "ci:security"])
    assert(commands.some((run: string) => run.split(" ").includes(check)));
  assert(!commands.some((run: string) => run.includes("scripts/local.ts")));
});
