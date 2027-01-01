// Failures: transitive consumers are missed, configuration/deletions narrow the
// suite, web runtime imports evade the graph, or the queue trusts a PR selection.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readdir,
  readFile,
  rm,
  rename,
  copyFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { parse } from "yaml";
import { fullInventory, partitionPlan } from "../scripts/ci-partitions.mjs";
import { dependencyPlan } from "../scripts/ci-plan.mjs";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "lux-ci-plan-"));
  for (const dir of ["src", "web", "test"]) await mkdir(join(root, dir));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      type: "module",
      scripts: {
        test: "node --test test/*.test.ts",
        "test:browser": "node --test test/session-expiry-browser.ts",
        "test:ui": "node --test test/layout-browser.ts",
        "test:hosted-browser": "node --test test/api-http.ts",
      },
    }),
  );
  await writeFile(join(root, "src/value.ts"), "export const value = 1;\n");
  await writeFile(
    join(root, "src/consumer.ts"),
    'export { value } from "./value.ts";\n',
  );
  await writeFile(join(root, "src/backend.ts"), "export const backend = 1;\n");
  await writeFile(join(root, "src/ui-value.ts"), "export const ui = 1;\n");
  await writeFile(
    join(root, "web/app.tsx"),
    'export { ui } from "../src/ui-value.ts";\n',
  );
  await writeFile(
    join(root, "test/value.test.ts"),
    'import test from "node:test"; import assert from "node:assert/strict"; import {value} from "../src/consumer.ts"; test("value",()=>assert.equal(value,1));\n',
  );
  await writeFile(
    join(root, "test/unrelated.test.ts"),
    'import test from "node:test";test("other",()=>{});\n',
  );
  await writeFile(join(root, "test/session-expiry-browser.ts"), "export {};\n");
  await writeFile(join(root, "test/layout-browser.ts"), "export {};\n");
  await writeFile(join(root, "test/api-http.ts"), "export {};\n");
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=CI",
      "-c",
      "user.email=ci@example.test",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "-m",
      "Fixture",
    ],
    { cwd: root },
  );
  const plan = (...changed: string[]) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          resolve("scripts/ci-plan.mjs"),
          "--root",
          root,
          "--changed",
          ...changed,
        ],
        { encoding: "utf8" },
      ),
    );
  return {
    root,
    plan,
    close: () => rm(root, { recursive: true, force: true }),
  };
}
test("schedule timing changes keep runtime tests and validation changes also select domain consumers", () => {
  const timing = dependencyPlan({ changed: ["src/schedule.ts"] });
  const validation = dependencyPlan({
    changed: ["src/schedule-validation.ts"],
  });

  assert.equal(timing.full, false);
  assert.equal(validation.full, false);
  assert(timing.unit.includes("test/schedule.test.ts"));
  assert(!timing.unit.includes("test/agent-brief.test.ts"));
  assert(validation.unit.includes("test/schedule.test.ts"));
  assert(validation.unit.includes("test/agent-brief.test.ts"));
});

test("PR selection follows transitive imports and includes browser runtime consumers", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(f.plan("src/value.ts").unit, ["test/value.test.ts"]);
    assert.deepEqual(f.plan("web/app.tsx").browser, [
      "test/session-expiry-browser.ts",
    ]);
    assert.deepEqual(f.plan("test/unrelated.test.ts").unit, [
      "test/unrelated.test.ts",
    ]);
  } finally {
    await f.close();
  }
});
test("configuration, deleted sources, and unknown inputs select the full feedback suite", async () => {
  const f = await fixture();
  try {
    for (const name of [
      "package.json",
      "src/deleted.ts",
      "migrations/001.sql",
    ]) {
      const plan = f.plan(name);
      assert.equal(plan.full, true);
      assert.equal(plan.unit.length, 2);
      assert.equal(plan.browser.length, 1);
    }
  } finally {
    await f.close();
  }
});

test("a change only in the docs runs no other test, and hides no other change", async () => {
  const f = await fixture();
  try {
    const docs = [
      "docs/content/index.mdx",
      "docs/lib/gone.ts",
      "docs/bun.lock",
    ];
    // Any other change selects a file whose imports are unknown.
    await writeFile(
      join(f.root, "test/unrelated.test.ts"),
      "await import(process.env.MODULE);\n",
    );
    assert.deepEqual(f.plan("README.md").unit, ["test/unrelated.test.ts"]);
    const plan = f.plan(...docs);
    assert.equal(plan.full, false);
    assert.deepEqual([plan.unit, plan.browser, plan.ui], [[], [], []]);
    assert.deepEqual(
      f.plan(...docs, "src/value.ts").unit,
      f.plan("src/value.ts").unit,
    );
    assert.equal(f.plan(...docs, "bun.lock").full, true);
  } finally {
    await f.close();
  }
});

// Feedback must execute the selected tests, reject a real transitive failure,
// retain the exact checked revision, and distinguish no work from a test pass.
test("the PR feedback command blocks a real transitive error and records recovery", async () => {
  const f = await fixture();
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: f.root, encoding: "utf8" }).trim();
  const execute = (base: string, runner = "self-hosted") => {
    const env = { ...process.env };
    env.GITHUB_STEP_SUMMARY = join(f.root, "summary.md");
    env.RUNNER_ENVIRONMENT = runner;
    delete env.NODE_TEST_CONTEXT;
    delete env.DATABASE_URL;
    delete env.LUX_TEST_DATABASE_URL;
    return spawnSync(
      process.execPath,
      [resolve("scripts/ci-feedback.mjs"), "--base", base],
      { cwd: f.root, encoding: "utf8", env },
    );
  };
  try {
    git("config", "user.name", "CI");
    git("config", "user.email", "ci@example.test");
    const base = git("rev-parse", "HEAD");
    await writeFile(join(f.root, "src/value.ts"), "export const value = 2;\n");
    git("add", ".");
    git("commit", "-m", "Broken transitive value");
    const concurrency = async () =>
      JSON.parse(
        await readFile(join(f.root, "test-results/suite-unit.json"), "utf8"),
      ).concurrency;
    const broken = execute(base);
    assert.equal(broken.status, 1, broken.stdout + broken.stderr);
    assert.equal(await concurrency(), 3);
    const receiptPath = join(f.root, "test-results/ci-feedback.json");
    const failed = JSON.parse(await readFile(receiptPath, "utf8"));
    assert.equal(failed.state, "failed");
    assert.equal(failed.sourceSha, git("rev-parse", "HEAD"));
    assert.deepEqual(failed.files, ["test/value.test.ts"]);
    await writeFile(
      join(f.root, "src/value.ts"),
      "export const value = 1; // repaired\n",
    );
    git("add", "src/value.ts");
    git("commit", "-m", "Repair transitive value");
    const repaired = execute(base, "github-hosted");
    assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
    assert.equal(await concurrency(), 5);
    const passed = JSON.parse(await readFile(receiptPath, "utf8"));
    assert.equal(passed.state, "passed");
    assert.deepEqual(passed.files, ["test/value.test.ts"]);
    assert.match(
      await readFile(join(f.root, "test-results/coverage/lcov.info"), "utf8"),
      /SF:src\/value.ts/,
    );
    assert.match(
      await readFile(join(f.root, "summary.md"), "utf8"),
      /passed\)\n\n[1-9]\d* of [1-9]\d* lines covered/,
    );
    const empty = execute(git("rev-parse", "HEAD"));
    assert.equal(empty.status, 0, empty.stdout + empty.stderr);
    assert.equal(
      JSON.parse(await readFile(receiptPath, "utf8")).state,
      "unchanged",
    );
    assert.match(
      await readFile(join(f.root, "summary.md"), "utf8"),
      /unchanged\)\n\nNo line coverage data/,
    );
    const invalid = execute("not-a-commit");
    assert.equal(invalid.status, 1);
    assert.equal(
      JSON.parse(await readFile(receiptPath, "utf8")).state,
      "failed",
    );
  } finally {
    await f.close();
  }
});
test("a real error hidden from PR selection still fails the full queue command", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, "src/value.ts"), "export const value = 2;\n");
    const deliberatelyWrongPlan = f.plan("test/unrelated.test.ts");
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    // This synthetic workspace has no committed candidate identity.
    delete childEnv.GITHUB_SHA;
    const feedback = spawnSync(
      process.execPath,
      ["--test", ...deliberatelyWrongPlan.unit],
      { cwd: f.root, encoding: "utf8", env: childEnv },
    );
    assert.equal(feedback.status, 0);
    const full = spawnSync(
      process.execPath,
      [
        resolve("scripts/test-suite.mjs"),
        "unit",
        "test/value.test.ts",
        "test/unrelated.test.ts",
      ],
      { cwd: f.root, encoding: "utf8", env: childEnv },
    );
    assert.notEqual(full.status, 0);
    const receipt = JSON.parse(
      await readFile(join(f.root, "test-results/suite-unit.json"), "utf8"),
    );
    assert.deepEqual(receipt.failedTests, [
      { file: "test/value.test.ts", name: "value" },
    ]);
    assert.equal(receipt.passed, false);
    assert.equal(receipt.sourceSha, null);
    const timings = JSON.parse(
      await readFile(join(f.root, "test-results/durations-unit.json"), "utf8"),
    );
    assert.equal(timings.files.length, 2);
    assert(
      timings.files.every((file: { elapsedMs: number }) => file.elapsedMs > 0),
    );
    assert.deepEqual(receipt.files, [
      "test/value.test.ts",
      "test/unrelated.test.ts",
    ]);
  } finally {
    await f.close();
  }
});

test("blobless checkout selection needs no old blobs or saved credentials", async () => {
  const f = await fixture();
  const clone = await mkdtemp(join(tmpdir(), "lux-ci-partial-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: f.root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  try {
    git("config", "user.name", "Partial clone check");
    git("config", "user.email", "check@local.invalid");
    git("config", "uploadpack.allowFilter", "true");
    await writeFile(
      join(f.root, "src/old.ts"),
      Array.from(
        { length: 100 },
        (_, i) => `export const value${i} = ${i};`,
      ).join("\n"),
    );
    git("add", ".");
    git("commit", "-m", "base");
    const base = git("rev-parse", "HEAD");
    await rename(join(f.root, "src/old.ts"), join(f.root, "src/new.ts"));
    await writeFile(
      join(f.root, "src/new.ts"),
      Array.from(
        { length: 100 },
        (_, i) => `export const value${i} = ${i + 1};`,
      ).join("\n"),
    );
    git("add", ".");
    git("commit", "-m", "rename");
    execFileSync(
      "git",
      [
        "clone",
        "--filter=blob:none",
        "--no-checkout",
        "--no-local",
        pathToFileURL(f.root).href,
        clone,
      ],
      { stdio: "pipe" },
    );
    execFileSync("git", ["checkout", "--detach", "HEAD"], {
      cwd: clone,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "remote",
        "set-url",
        "origin",
        pathToFileURL(join(clone, "offline")).href,
      ],
      { cwd: clone },
    );
    const plan = JSON.parse(
      execFileSync(
        process.execPath,
        [resolve("scripts/ci-plan.mjs"), "--root", clone, "--base", base],
        { encoding: "utf8" },
      ),
    );
    assert.equal(plan.full, true);
    assert.equal(plan.unit.length, 2);
  } finally {
    await f.close();
    await rm(clone, { recursive: true, force: true });
  }
});

// Failures: optional layout selection hides a critical journey, misses a shared
// UI import, trusts mutable/missing history, or accepts the wrong candidate.
test("UI selection follows rendered dependencies while backend changes keep only critical browsers", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(f.plan("src/backend.ts").ui, []);
    for (const changed of [
      "web/app.tsx",
      "src/ui-value.ts",
      "test/layout-browser.ts",
    ])
      assert.deepEqual(f.plan(changed).ui, ["test/layout-browser.ts"]);
    for (const changed of [
      "web/styles.css",
      "public/logo.svg",
      "app/page.tsx",
      "bun.lock",
      "src/deleted.ts",
      ".github/workflows/check.yml",
    ])
      assert.deepEqual(f.plan(changed).ui, ["test/layout-browser.ts"]);
  } finally {
    await f.close();
  }
});

test("integration selection keeps complete core, unit and hosted inventories and validates its immutable base", async () => {
  for (const changed of ["src/backend.ts", "src/ui-value.ts"]) {
    const f = await fixture();
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: f.root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    try {
      git("config", "user.name", "CI");
      git("config", "user.email", "ci@example.test");
      const base = git("rev-parse", "HEAD");
      git("checkout", "-b", "feature");
      await writeFile(join(f.root, changed), "export const changed = 2;\n");
      git("add", ".");
      git("commit", "-m", "Change");
      git("checkout", "-b", "integration", base);
      git("merge", "--no-ff", "-m", "Candidate", "feature");
      const candidate = git("rev-parse", "HEAD");
      const expected =
        changed === "src/backend.ts"
          ? ["test/session-expiry-browser.ts"]
          : ["test/layout-browser.ts", "test/session-expiry-browser.ts"];
      const inventory = await fullInventory({
        root: f.root,
        env: { CANDIDATE: candidate, LUX_CI_UI_SCOPE: "candidate" },
      });
      assert.deepEqual(inventory.browser, expected);
      assert.deepEqual(inventory.unit, [
        "test/unrelated.test.ts",
        "test/value.test.ts",
      ]);
      assert.deepEqual(inventory.hosted, ["test/api-http.ts"]);
      for (const env of [
        {},
        { CANDIDATE: candidate },
        {
          CANDIDATE: candidate,
          LUX_CI_UI_SCOPE: "candidate",
          VALIDATE_MAIN: "true",
        },
        {
          CANDIDATE: candidate,
          LUX_CI_UI_SCOPE: "candidate",
          LUX_CI_DIAGNOSTIC: "true",
        },
      ])
        assert.deepEqual((await fullInventory({ root: f.root, env })).browser, [
          "test/layout-browser.ts",
          "test/session-expiry-browser.ts",
        ]);
      await assert.rejects(
        () =>
          fullInventory({
            root: f.root,
            env: { CANDIDATE: base, LUX_CI_UI_SCOPE: "candidate" },
          }),
        /candidate|source/i,
      );
      await assert.rejects(
        () =>
          fullInventory({
            root: f.root,
            env: { CANDIDATE: "invalid", LUX_CI_UI_SCOPE: "candidate" },
          }),
        /candidate/i,
      );
      if (changed === "src/backend.ts") {
        // Execute the selected retained journey through the real scheduler.
        // Its assertion must fail even when no optional layouts were selected.
        await writeFile(
          join(f.root, "test/session-expiry-browser.ts"),
          `import assert from 'node:assert/strict';assert.equal(process.env.CANDIDATE,${JSON.stringify(candidate)});assert.fail('retained core failure');`,
        );
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          GITHUB_SHA: candidate,
          CANDIDATE: candidate,
        };
        delete env.NODE_TEST_CONTEXT;
        const child = spawnSync(
          process.execPath,
          [resolve("scripts/test-suite.mjs"), "browser", ...inventory.browser],
          { cwd: f.root, env, encoding: "utf8" },
        );
        assert.equal(child.status, 1, child.stdout + child.stderr);
        assert.match(child.stdout + child.stderr, /retained core failure/);
        const receipt = JSON.parse(
          await readFile(
            join(f.root, "test-results/suite-browser.json"),
            "utf8",
          ),
        );
        assert.equal(receipt.passed, false);
        assert.equal(receipt.sourceSha, candidate);
        assert.deepEqual(receipt.tasks, ["test/session-expiry-browser.ts"]);
      }
      // A shallow checkout cannot justify dropping optional UI checks.
      await writeFile(join(f.root, ".git/shallow"), candidate + "\n");
      assert.deepEqual(
        (
          await fullInventory({
            root: f.root,
            env: { CANDIDATE: candidate, LUX_CI_UI_SCOPE: "candidate" },
          })
        ).browser,
        ["test/layout-browser.ts", "test/session-expiry-browser.ts"],
      );
    } finally {
      await f.close();
    }
  }
});

test("the previous dependency-free workflow can compute its complete UI inventory", async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.root, "scripts"));
    for (const name of [
      "ci-partitions.mjs",
      "ci-plan.mjs",
      "test-cases.mjs",
      "test-shards.mjs",
      "ci-production-build.mjs",
      "ci-archive.mjs",
      "ci-shared-app.mjs",
      "ci-worker-cache.mjs",
      "ci-store.mjs",
      "checked-source.mjs",
      "ci-test-durations.json",
      "site-release.mjs",
    ])
      await copyFile(resolve("scripts", name), join(f.root, "scripts", name));
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import {fullInventory} from './scripts/ci-partitions.mjs';console.log(JSON.stringify(await fullInventory({env:{}})));`,
      ],
      { cwd: f.root, encoding: "utf8" },
    );
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.deepEqual(JSON.parse(child.stdout).browser, [
      "test/layout-browser.ts",
      "test/session-expiry-browser.ts",
    ]);
  } finally {
    await f.close();
  }
});

// Failure cases: the unit job's receipt never arrives, says its tests failed,
// comes from another run, or lists fewer tests, and the release still passes.
test("the gate needs every unit and service receipt from this run", async () => {
  const f = await fixture();
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: f.root,
      encoding: "utf8",
    }).trim();
    const identity = { sourceSha: sha, runId: "42", runAttempt: "1" };
    const manifest = join(f.root, "package.json");
    const pkg = JSON.parse(await readFile(manifest, "utf8"));
    pkg.scripts["test:hosted-browser"] += " test/hosted-browser.ts";
    await writeFile(manifest, JSON.stringify(pkg));
    await writeFile(join(f.root, "test/hosted-browser.ts"), "export {};");
    const counts = { unit: 2, browser: 1, hosted: 3 };
    const receipts: any[] = partitionPlan(
      await fullInventory({ root: f.root, env: {} }),
      counts,
    ).map((partition) => ({ ...identity, ...partition, passed: true }));
    const unit = receipts.filter(({ suite }) => suite === "unit");
    await mkdir(join(f.root, ".cache/ci-results"), { recursive: true });
    const { jobs } = parse(
      await readFile(".github/workflows/queue-integration.yml", "utf8"),
      { merge: true },
    );
    const { run: carry } = jobs.gate.steps.find((step: any) =>
      step.name?.startsWith("Read the receipts"),
    );
    const { run: send } = jobs.unit.steps.find(
      (step: any) => step.id === "receipt",
    );
    // What the unit job writes for one shard, exactly as the workflow does it.
    const output = async (receipt: any, shard: number) => {
      await mkdir(join(f.root, "test-results"), { recursive: true });
      await writeFile(
        join(f.root, "test-results/ci-partition.json"),
        JSON.stringify(receipt, null, 2),
      );
      const file = join(f.root, "job-output");
      await rm(file, { force: true });
      execFileSync("bash", ["-e", "-c", send], {
        cwd: f.root,
        env: {
          PATH: process.env.PATH,
          NODE_ENV: "test",
          GITHUB_OUTPUT: file,
          SHARD: String(shard),
        },
      });
      const line = await readFile(file, "utf8");
      const [, name, value] = /^(receipt-\d)=([\w+/=]+)\n$/.exec(line)!;
      assert.equal(name, `receipt-${shard}`);
      return value;
    };
    const group = (name: string) =>
      receipts.filter(({ suite }) => suite === name);
    const [firstService, secondService, thirdService] = group("hosted");
    const checks = receipts.filter(
      ({ suite }) =>
        !["prepare", "unit", "local", "hosted", "worker"].includes(suite),
    );
    const jobsByName = {
      PREPARE: JSON.stringify({
        "receipt-1": await output(group("prepare"), 1),
      }),
      CHECKS: JSON.stringify({ "receipt-1": await output(checks, 1) }),
      WORKER_SERVICES: JSON.stringify({
        "receipt-1": await output(
          [firstService, ...group("worker"), ...group("local")],
          1,
        ),
      }),
      SERVICES: JSON.stringify({
        "receipt-2": await output(secondService, 2),
        "receipt-3": await output(thirdService, 3),
      }),
    };
    const verify = async (
      units: any[],
      overrides: Record<string, string> = {},
    ) => {
      await rm(join(f.root, "receipt.json"), { force: true });
      for (const name of await readdir(join(f.root, ".cache/ci-results")))
        if (name.startsWith("job-output-"))
          await rm(join(f.root, ".cache/ci-results", name), {
            recursive: true,
          });
      const outputs: Record<string, string | undefined> = {};
      for (const [index, receipt] of units.entries())
        outputs[`receipt-${index + 1}`] = receipt
          ? await output(receipt, index + 1)
          : "";
      execFileSync("bash", ["-e", "-c", carry], {
        cwd: f.root,
        env: {
          PATH: process.env.PATH,
          NODE_ENV: "test",
          UNIT: JSON.stringify(outputs),
          ...jobsByName,
          ...overrides,
        },
      });
      const { status } = spawnSync(
        process.execPath,
        [resolve("scripts/ci-partitions.mjs"), "verify"],
        {
          cwd: f.root,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            NODE_ENV: "test",
            GITHUB_RUN_ID: identity.runId,
            GITHUB_RUN_ATTEMPT: identity.runAttempt,
            LUX_CI_PARTITION_COUNTS: JSON.stringify(counts),
          },
        },
      );
      const receipt = await readFile(join(f.root, "receipt.json"), "utf8")
        .then(JSON.parse)
        .catch(() => null);
      assert.equal(status === 0, receipt !== null);
      return receipt;
    };
    assert.equal((await verify(unit)).partitions.length, receipts.length);
    for (const key of ["PREPARE", "WORKER_SERVICES", "SERVICES"])
      assert.equal(await verify(unit, { [key]: "{}" }), null);
    for (const shard of [2, 3]) {
      const services = JSON.parse(jobsByName.SERVICES);
      delete services[`receipt-${shard}`];
      assert.equal(
        await verify(unit, { SERVICES: JSON.stringify(services) }),
        null,
      );
    }
    const [first, second] = unit;
    for (const units of [
      [],
      [first, null],
      [first, first],
      [first, { ...second, passed: false }],
      [first, { ...second, runId: "41" }],
      [first, { ...second, tasks: [] }],
      [first, second, second],
    ])
      assert.equal(await verify(units), null);
  } finally {
    await f.close();
  }
});
