// Failure cases: releases wait for an artificial batch, lose the controller
// wakeup, or attempt the retired deployment path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
              // The first machine also owns the partitions that are not split.
              .replace(
                /\$\{\{ matrix\.shard == 1 && '(.+?)' \|\| '' \}\}/,
                shard === 1 ? "$1" : "",
              )
              .match(/\w+ \d+/g)!
              .map((name: string) => name.replace(" ", "/")),
        );
      }),
  );
  const plan = partitionPlan(
    {
      unit: ["test/a.test.ts", "test/d.test.ts"],
      browser: ["test/b.ts", "test/e.ts"],
      hosted: ["test/c.ts", "test/f.ts", "test/g.ts"],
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
  for (const name of ["prepare", "images", "unit", "checks"])
    assert.equal(jobs[name].needs, "admit");
  // The image is ready long before the app, which the services also need.
  assert.deepEqual(jobs.services.needs, ["admit", "images"]);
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
  for (const name of ["prepare", "unit", "checks", "services", "images"])
    assert.match(
      jobs[name]["runs-on"],
      /^\$\{\{ vars\.\w+ \|\| 'ubuntu-24\.04/,
    );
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
    // The gate reads every receipt from its job's outputs. Shards that share an
    // output overwrite each other.
    assert(
      steps.some(
        (step: any) =>
          step.name === "Send the receipt to the gate" &&
          step.if === "always()",
      ),
    );
    for (const shard of jobs[name].strategy?.matrix.shard ?? [1])
      assert.equal(
        jobs[name].outputs[`receipt-${shard}`],
        `\${{ steps.receipt.outputs.receipt-${shard} }}`,
      );
    assert.equal(
      jobs.gate.steps.find(
        (step: any) => step.name === "Read the receipts from the job outputs",
      ).env[name.toUpperCase()],
      `\${{ toJSON(needs.${name}.outputs) }}`,
    );
  }
  // A GitHub machine has no artifact store, so it copies the app into its own.
  for (const name of ["checks", "services"]) {
    const names = jobs[name].steps.map(
      (step: any) => step.name || step.with?.name || step.run,
    );
    const order = [
      "Give a GitHub machine its own artifact store",
      "Wait until the app is built",
      "queue-app-${{ inputs.candidate }}",
      name === "checks"
        ? "node scripts/ci-artifact.mjs app"
        : "node scripts/local.ts ${{ matrix.shard == 1 && 'test-integration' || 'test-hosted' }}",
    ].map((step) => names.indexOf(step));
    assert(order[0] >= 0 && order.every((at, i) => !i || at > order[i - 1]));
  }
  assert(
    jobs.unit.steps.some(
      (step: any) =>
        step.run ===
          "bun scripts/ci-partitions.mjs receipt unit ${{ matrix.shard }}" &&
        step.if === "always()",
    ),
  );
  for (const check of ["lint", "format:check", "check", "ci:security"])
    assert(
      commands.some((run: string) => run.split(/[^\w:]+/).includes(check)),
    );
  assert(!commands.some((run: string) => run.includes("scripts/local.ts")));
});

// The image built in every release, yet its server could not start.
test("a release needs a self-hosted server that starts", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  const last = jobs.server.steps.at(-1);
  assert.equal(last.run, "bun run test:self-hosted");
  for (const { "continue-on-error": ignored } of [jobs.server, last])
    assert.equal(ignored, undefined);
  assert(jobs.gate.needs.includes("server"));
  const at = (match: (step: any) => boolean) =>
    jobs.gate.steps.findIndex(match);
  const required = at(
    (step) => step.name === "Require the self-hosted server check",
  );
  const step = jobs.gate.steps[required];
  assert.equal(step.if, "always() && needs.server.result != 'success'");
  assert(
    required <
      at((step) => step.with?.name === "queue-receipt-${{ inputs.candidate }}"),
    "The receipt that allows the release comes after this check",
  );
  // A server that cannot start needs a fix. Trying the same code again wastes
  // the release's only retry.
  const cwd = await mkdtemp(join(tmpdir(), "lux-server-check-"));
  try {
    await mkdir(join(cwd, "test-results"));
    const file = join(cwd, "test-results/integration-failure.json");
    for (const [RESULT, kind] of [
      ["failure", "test-failure"],
      ["cancelled", "missing"],
    ]) {
      await writeFile(file, '{"partitions":[]}');
      const { status } = spawnSync("bash", ["-e", "-c", step.run], {
        cwd,
        env: { ...process.env, RESULT },
      });
      assert.notEqual(status, 0);
      assert.deepEqual(JSON.parse(await readFile(file, "utf8")).partitions, [
        { suite: "server", shard: 1, kind },
      ]);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

// On the Mac mini the shards of a job share one store, which refuses to save a
// name twice. On GitHub each shard has its own, so only this check notices.
test("shards that share the Mac mini's store never save the same name twice", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  for (const [job, { strategy, steps }] of Object.entries<any>(jobs)) {
    if ((strategy?.matrix.shard ?? []).length < 2) continue;
    for (const step of steps)
      if (
        step.uses === "./.github/actions/store" &&
        step.if !== "runner.environment == 'github-hosted'"
      )
        assert(
          step.with.name.includes("${{ matrix.shard }}") ||
            step.with.overwrite === "true",
          `${job} saves ${step.with.name} once for every shard`,
        );
  }
});

// Pull request workflows can read this cache.
test("the app is shared through GitHub's cache only without its private keys", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  const saves = Object.values<any>(jobs).flatMap(({ steps }) =>
    steps.filter(
      (step: any) =>
        step.uses?.startsWith("actions/cache/save@") &&
        step.with.path.includes("next-build.tgz"),
    ),
  );
  assert.equal(saves.length, 1);
  assert.equal(saves[0].if, "hashFiles('scripts/ci-shared-app.mjs') != ''");
  // Next's compiler cache holds the same keys, so it stays on the Mac mini.
  for (const step of Object.values<any>(jobs).flatMap(({ steps }) => steps))
    if (step.uses?.startsWith("actions/cache/"))
      assert(!step.with.path.includes(".next"), step.with.path);
});

// The build job runs every package of the app, so the token must be gone by
// then. The deployable build holds private keys, and pull request workflows can
// read GitHub's cache and download its artifacts.
test("the build never gets the Vercel token, and leaves GitHub's machines only encrypted", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  const { steps } = jobs.prepare;
  const build = steps.findIndex((step: any) =>
    step.run?.includes("create-application"),
  );
  const withToken = steps.flatMap((step: any, index: number) =>
    JSON.stringify(step).includes("secrets.VERCEL_TOKEN") ? [index] : [],
  );
  assert.deepEqual(
    withToken.map((index: number) => steps[index].run),
    [
      "node scripts/ci-vercel-build.mjs configure",
      "node scripts/ci-sealed-build.mjs key",
    ],
  );
  assert(withToken.every((index: number) => index < build));
  assert(!JSON.stringify(jobs.prepare.env).includes("secrets."));

  const onGithub = "runner.environment == 'github-hosted'";
  const onMini = "runner.environment == 'self-hosted'";
  for (const step of steps) {
    const path = String(step.with?.path ?? "");
    if (path.includes("vercel-build")) assert.equal(step.if, onMini);
    assert(!step.uses?.startsWith("actions/upload-artifact@"));
  }
  const saves = steps.filter(
    (step: any) => step.with?.path === "sealed-build.bin",
  );
  assert.equal(saves.length, 1);
  assert.equal(saves[0].if, onGithub);
  const { deployable, gate } = jobs;
  assert.equal(
    deployable.steps.find((step: any) => step.with?.["fail-on-cache-miss"]).with
      .key,
    saves[0].with.key,
  );
  assert(
    gate.steps.some(
      (step: any) =>
        step.if ===
        "always() && needs.prepare.outputs.sealed-sha256 != '' && (needs.deployable.result != 'success' || needs.remove-sealed.result != 'success')",
    ),
  );

  // Its removal waits for the only reader and runs whatever happened to it.
  const removal = jobs["remove-sealed"];
  assert.deepEqual(removal.needs, ["prepare", "deployable"]);
  assert.match(removal.if, /^always\(\) && /);
  assert.deepEqual(removal.permissions, { actions: "write" });
  assert(saves[0].with.key.startsWith("queue-sealed-"));
  assert.match(removal.steps[0].run, /key=queue-sealed-&/);
  assert(!JSON.stringify(removal).includes("secrets."));
});
