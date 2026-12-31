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
  assert.equal(
    jobs.prepare["runs-on"],
    "${{ vars.LUX_APP_BUILD_RUNNER == 'lux-mini-build-arm64' && 'lux-mini-build-arm64' || 'ubuntu-24.04-arm' }}",
  );
  for (const name of ["unit", "checks", "services", "images"])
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
            step.with.overwrite === "true" ||
            step.with.keep === "true",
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

// The build job runs every package of the app, and a runner keeps its job's
// secrets in memory, so on GitHub's machines that job must not have the token.
// The settings and the deployable build are private, and pull request workflows
// can read GitHub's cache.
test("the build never gets the Vercel token, and private files cross only encrypted", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  const { settings, prepare, deployable, gate } = jobs;
  const onMini = "runner.environment == 'self-hosted'";
  const holdsToken = (value: unknown) =>
    JSON.stringify(value).includes("secrets.VERCEL");
  // The build reads production secrets only on the Mac mini, and only to
  // download the settings, before the build runs.
  assert.equal(
    prepare.environment,
    "${{ vars.LUX_APP_BUILD_RUNNER == 'lux-mini-build-arm64' && 'Production' || '' }}",
  );
  assert(!holdsToken({ ...prepare, steps: [] }));
  const withToken = prepare.steps.filter(holdsToken);
  assert.equal(withToken.length, 1);
  assert.equal(withToken[0].if, onMini);
  assert.equal(withToken[0].run, "node scripts/ci-vercel-build.mjs configure");
  assert(
    prepare.steps.indexOf(withToken[0]) <
      prepare.steps.findIndex((step: any) =>
        step.run?.includes("create-application"),
      ),
  );
  // The job with the token installs none of the app's packages.
  assert.equal(
    settings.if,
    "vars.LUX_APP_BUILD_RUNNER != 'lux-mini-build-arm64'",
  );
  assert.deepEqual(
    settings.steps.flatMap(({ uses }: any) => uses?.split("@")[0] ?? []),
    [
      "actions/checkout",
      "oven-sh/setup-bun",
      "actions/setup-node",
      "actions/cache/restore",
      "actions/cache/save",
    ],
  );
  assert(!settings.steps.some((step: any) => /bun install/.test(step.run)));

  // Everything these jobs share is public, encrypted, or stays on the Mac mini.
  const shared = [settings, prepare].flatMap(({ steps }) =>
    steps.filter((step: any) => {
      assert(!step.uses?.startsWith("actions/upload-artifact@"));
      if (step.uses === "./.github/actions/store")
        assert(step.if.endsWith(onMini));
      return step.uses?.startsWith("actions/cache/save@");
    }),
  );
  assert.deepEqual(
    shared.map((step: any) => step.with.path.trim().split("\n")),
    [
      ["sealed-settings.bin"],
      ["settings-key.txt"],
      ["next-build.tgz", "next-build.json"],
      ["sealed-build.bin"],
    ],
  );
  const saved = new Set(shared.map((step: any) => step.with.key));
  for (const { steps } of [settings, prepare, deployable])
    for (const step of steps)
      if (step.uses?.startsWith("actions/cache/restore@")) {
        assert(saved.has(step.with.key), step.with.key);
        assert.equal(step.with["fail-on-cache-miss"], true);
      }

  // A build on GitHub needs the hand-over, even if its details are missing.
  assert.equal(prepare.outputs.machine, "${{ runner.environment }}");
  assert.equal(
    deployable.if,
    "needs.prepare.outputs.machine == 'github-hosted'",
  );
  assert(
    gate.steps.some(
      (step: any) =>
        step.if ===
        "always() && needs.prepare.outputs.machine != 'self-hosted' && (needs.settings.result != 'success' || needs.deployable.result != 'success' || needs.remove-sealed.result != 'success')",
    ),
  );
  // The removal waits for every reader and runs whatever happened to them.
  const removal = jobs["remove-sealed"];
  assert.deepEqual(removal.needs, ["settings", "prepare", "deployable"]);
  assert.equal(
    removal.if,
    "always() && needs.prepare.outputs.machine != 'self-hosted'",
  );
  assert.deepEqual(removal.permissions, { actions: "write" });
  assert.match(removal.steps[0].run, /key=queue-sealed-&/);
  assert.doesNotMatch(removal.steps[0].run, /DELETE.*\|\| true/);
  assert(!JSON.stringify(removal).includes("secrets."));
  for (const step of shared)
    if (step.with.path.startsWith("sealed-"))
      assert(step.with.key.startsWith("queue-sealed-"));
});

test("cleanup tries both encrypted files and retries only the ones left", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  const step = jobs["remove-sealed"].steps[0];
  const cwd = await mkdtemp(join(tmpdir(), "lux-cleanup-"));
  try {
    for (const failure of ["once", "always", "list", "none"]) {
      const result = spawnSync(
        "bash",
        [
          "-e",
          "-c",
          `
        rm -f tried
        touch 11 22
        sleep() { :; }
        gh() {
          if [ "$3" = DELETE ]; then
            id="\${4##*/}"
            echo "$id"
            if [ "$id" = 11 ] && [ "$FAIL" != none ] && { [ "$FAIL" = always ] || [ ! -f tried ]; }; then
              touch tried
              echo "HTTP 502" >&2
              return 1
            fi
            rm "$id"
          else
            if [ "$FAIL" = list ] && [ ! -f 22 ]; then return 1; fi
            for id in 11 22; do
              if [ -f "$id" ]; then echo "$id"; fi
            done
          fi
        }
        ${step.run}
      `,
        ],
        {
          cwd,
          env: { NODE_ENV: "test", FAIL: failure, PATH: "/usr/bin:/bin" },
          encoding: "utf8",
          timeout: 5000,
        },
      );
      assert.equal(
        result.status,
        failure === "once" || failure === "none" ? 0 : 1,
        result.stderr,
      );
      assert.deepEqual(
        result.stdout.match(/^\d+$/gm),
        failure === "list" || failure === "none"
          ? ["11", "22"]
          : ["11", "22", "11"],
      );
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

// A stalled download may be tried once more. A file that fails its check may not.
test("only the download of the encrypted build is tried a second time", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  const { steps, "timeout-minutes": limit } = jobs.deployable;
  const at = steps.findIndex((step: any) => step.id === "download");
  const [first, report, second, check] = steps.slice(at);
  assert.equal(first["continue-on-error"], true);
  for (const step of [report, second])
    assert.equal(step.if, "steps.download.outcome != 'success'");
  assert.match(report.run, /::warning::/);
  assert.deepEqual(second.with, first.with);
  assert(first["timeout-minutes"] + second["timeout-minutes"] < limit);
  assert.match(check.run, /ci-sealed-build\.mjs open/);
  assert.equal(
    steps[at + 4].run,
    "node scripts/ci-vercel-build.mjs verify-handover",
  );
  assert.equal(steps[at + 5].uses, "./.github/actions/store");
  const cleanup = steps[at + 6];
  assert.equal(cleanup.if, "always()");
  assert.equal(
    cleanup.run,
    "rm -f vercel-build.tgz vercel-build.json sealed-build.bin",
  );
  // Nothing else in these jobs may hide a failure.
  for (const { steps } of [jobs.settings, jobs.prepare, jobs.deployable])
    for (const step of steps)
      assert.equal(Boolean(step["continue-on-error"]), step === first);
});

// Without this the jobs would fail only when both run on the Mac mini.
test("a job on the Mac mini gets an app that was built on GitHub", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  for (const name of ["checks", "services"]) {
    const steps = jobs[name].steps.filter(
      (step: any) =>
        step.name === "Wait until the app is built" ||
        step.with?.path?.includes("next-build.tgz"),
    );
    assert.equal(steps.length, 3);
    for (const step of steps)
      assert.equal(
        step.if,
        "runner.environment == 'github-hosted' || vars.LUX_APP_BUILD_RUNNER != 'lux-mini-build-arm64'",
      );
    assert.equal(steps[2].with.keep, "true");
  }
});
