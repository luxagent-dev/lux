// Failure cases: releases wait for an artificial batch, lose the controller
// wakeup, or attempt the retired deployment path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";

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

// A dashboard check must start even while the production build is running or
// fails. Runtime checks still require that exact build, and every suite keeps
// the candidate guard, failure propagation, budget and evidence upload.
test("only runtime validation waits for the production artifact", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  const suites = Object.entries(jobs).flatMap(([name, job]: [string, any]) =>
    (job.strategy?.matrix.include || []).map((entry: any) => ({
      ...entry,
      name,
      needs: job.needs,
      steps: job.steps,
    })),
  );
  assert.deepEqual(suites.map(({ suite }) => suite).sort(), [
    "browser",
    "runtime",
    "unit",
  ]);
  for (const { suite, needs, steps } of suites) {
    assert.equal(needs, suite === "runtime" ? "prepare" : undefined);
    assert.equal(steps[0].name, "Validate the candidate identity");
    assert(
      steps.some(
        (step: any) =>
          step.run === "node scripts/local.ts test-${{ matrix.suite }}",
      ),
    );
    assert(
      steps.some(
        (step: any) =>
          step.run === "node scripts/ci-budget.mjs" && step.if === "always()",
      ),
    );
    assert(
      steps.some(
        (step: any) =>
          step.with?.name?.startsWith("queue-acceptance-") &&
          step.if === "always()",
      ),
    );
  }
});
