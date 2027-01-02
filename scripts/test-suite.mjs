import { removePublisherSettings } from "../src/publisher-environment.ts";
import { testInventory } from "./ci-plan.mjs";
import { checkedSourceSha } from "./checked-source.mjs";
import { balancedTestShards, testsWithoutApp } from "./test-shards.mjs";
import {
  caseTasks,
  caseWrappers,
  caseDurations,
  testMatrix,
} from "./test-cases.mjs";
import { reuseProductionBuild } from "./ci-production-build.mjs";
import { unitBrowserFiles, runtimeBrowserFiles } from "./ci-browser-lanes.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { run } from "node:test";
import { spec, junit } from "node:test/reporters";
import { compose } from "node:stream";
import { finished } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import durations from "./test-report.mjs";
import { bunTestDurations, nodeTestFiles, runBunTests } from "./bun-tests.mjs";
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { availableParallelism } from "node:os";
removePublisherSettings(process.env);
const sourceSha = checkedSourceSha();
const kind = process.argv[2];
assert(["unit", "browser", "browser-unit", "hosted"].includes(kind));
const arguments_ = process.argv.slice(3);
const splitLanes = arguments_.includes("--split-lanes");
const focused = arguments_.includes("--focused");
const concurrencyOptions = arguments_.filter((value) =>
  value.startsWith("--concurrency="),
);
assert(concurrencyOptions.length <= 1, "Supply concurrency once.");
const explicitFiles = arguments_.filter(
  (value) =>
    !value.startsWith("--concurrency=") &&
    value !== "--split-lanes" &&
    value !== "--focused",
);
if (focused) {
  const [file] = explicitFiles;
  assert(
    kind === "unit" &&
      explicitFiles.length === 1 &&
      file &&
      testInventory().unit.includes(file),
    "Choose one unit test file: bun run test:unit test/name.test.ts",
  );
}
const planned = () =>
  JSON.parse(
    readFileSync(
      process.env.LUX_TEST_PLAN || "test-results/ci-plan.json",
      "utf8",
    ),
  )[kind];
// A release names every hosted test and runs those in its plan, which has fewer
// when only public pages changed.
const releasePlan =
  kind === "hosted" && process.env.LUX_CI_UI_SCOPE === "candidate";
const inventory =
  explicitFiles.length && !releasePlan ? explicitFiles : planned();
assert(
  Array.isArray(inventory) &&
    inventory.every((path) => /^test\/[\w-]+(?:\.test)?\.ts$/.test(path)),
);
const estimates = JSON.parse(
  readFileSync(new URL("ci-test-durations.json", import.meta.url), "utf8"),
);
const delegated =
  kind === "browser" &&
  splitLanes &&
  process.env.LUX_CI_REVIEW_CLI_LANE === "unit"
    ? [...unitBrowserFiles, ...runtimeBrowserFiles].filter((file) =>
        inventory.includes(file),
      )
    : [];
let files = inventory.filter((file) => !delegated.includes(file));
const casesEnabled = process.env.LUX_CI_CASES === "true";
let tasks = casesEnabled
  ? caseTasks(kind, files)
  : files.map((file) => ({ id: file, file, values: {}, weight: 1 }));
const taskInventory = tasks.map((task) => task.id);
const taskDurations = caseDurations(
  tasks,
  estimates[kind === "browser-unit" ? "browser" : kind],
);
let shard = null;
if (
  process.env.LUX_TEST_SHARD ||
  (kind === "browser" && process.env.LUX_BROWSER_SHARD)
) {
  const index = Number(
    process.env.LUX_TEST_SHARD || process.env.LUX_BROWSER_SHARD,
  );
  const count = Number(
    process.env.LUX_TEST_SHARDS || process.env.LUX_BROWSER_SHARDS,
  );
  assert(
    Number.isInteger(index) && index >= 1 && index <= count,
    "Invalid browser shard.",
  );
  const selected = new Set(
    balancedTestShards(
      tasks.map((task) => task.id).sort(),
      taskDurations,
      count,
      kind,
    )[index - 1],
  );
  tasks = tasks.filter((task) => selected.has(task.id));
  files = [...new Set(tasks.map((task) => task.file))];
  assert(tasks.length > 0, "An empty shard cannot validate a release.");
  shard = { index, count };
}
mkdirSync("test-results", { recursive: true });
rmSync(`test-results/failures-${kind}.json`, { force: true });
const seed = Number(
  BigInt(process.env.LUX_TEST_SEED || process.env.GITHUB_RUN_ID || Date.now()) %
    4294967296n,
);
// Node 24's native randomization serializes test files. Shuffle the inventory
// ourselves so replayable file order and bounded process parallelism coexist.
let randomState = seed;
const executableFiles = await caseWrappers(tasks);
const executionDurations = Object.fromEntries(
  executableFiles.map((file, index) => [file, taskDurations[tasks[index].id]]),
);
let orderedFiles = [...executableFiles];
for (let index = orderedFiles.length - 1; index > 0; index--) {
  randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
  const next = randomState % (index + 1);
  [orderedFiles[index], orderedFiles[next]] = [
    orderedFiles[next],
    orderedFiles[index],
  ];
}
// Browser processes already own separate state. Start long files first so a
// seeded shuffle cannot leave one expensive check after the other slots empty.
// Test order inside each file remains seeded, and unit file order stays shuffled.
if (kind !== "unit")
  orderedFiles = balancedTestShards(orderedFiles, executionDurations, 1)[0];
// The tests that can run before the app is built use the time until then.
if (process.env.LUX_CI_APP_READY) {
  const early = orderedFiles.filter((file) => testsWithoutApp.includes(file));
  orderedFiles = [
    ...early,
    ...orderedFiles.filter((file) => !early.includes(file)),
  ];
}
const started = performance.now();
// Prepare the checked production application once before browser processes
// start. Concurrent gallery/theme fixtures must not launch competing dev servers.
const checkedBrowserBuild =
  kind === "browser" &&
  process.env.GITHUB_ACTIONS === "true" &&
  !!process.env.CANDIDATE &&
  files.some((file) =>
    [
      "test/design-explorer-browser.ts",
      "test/theme-switch-browser.ts",
      "test/demo-page-browser.ts",
      "test/homepage-browser.ts",
      "test/search-pages-browser.ts",
    ].includes(file),
  );
if (
  checkedBrowserBuild &&
  !(await reuseProductionBuild().then(
    () => true,
    () => false,
  ))
) {
  const shared = process.env.LUX_CI_SHARED_BROWSER_BUILD === "true";
  for (const args of [
    ...(!shared ? [["scripts/ci-artifact.mjs", "app"]] : []),
    ["scripts/ci-production-build.mjs", "restore"],
    // The archive also contains dist; retain this candidate's local web bundle.
    ...(!shared ? [["scripts/build-web.mjs"]] : []),
  ])
    execFileSync(process.execPath, args, {
      stdio: "inherit",
      timeout: 240_000,
    });
}
// Few tests use Firefox. Only the machine that runs one downloads it, so the
// other jobs and the shared browser cache stay as they are.
// This finds `import { firefox } from "playwright"` in a browser or hosted test
// itself, not in a unit test or in a file the test imports.
if (
  kind !== "unit" &&
  files.some((file) =>
    /import\s*\{[^}]*\bfirefox\b[^}]*\}\s*from "playwright"/.test(
      readFileSync(file, "utf8"),
    ),
  )
)
  execFileSync(
    "bash",
    [join(import.meta.dirname, "ci-browser-tools.sh"), "firefox"],
    {
      stdio: "inherit",
      timeout: 240_000,
    },
  );
const release = process.env.LUX_RELEASE_TESTS === "true";
const environment = { ...process.env, LUX_TEST_MATRIX: testMatrix() };
delete environment.LUX_RELEASE_TESTS;
delete environment.LUX_SANDBOX_CLI;
// Only the unit shard that owns the sandbox test needs the pinned CLI.
if (
  release &&
  kind === "unit" &&
  files.includes("test/codex-sandbox.test.ts")
) {
  const directory = join(import.meta.dirname, "release-sandbox");
  const start = performance.now();
  execFileSync(
    "npm",
    [
      "ci",
      "--include=optional",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--fetch-retries=0",
    ],
    {
      cwd: directory,
      stdio: "inherit",
    },
  );
  const { dependencies } = JSON.parse(
    readFileSync(join(directory, "package.json"), "utf8"),
  );
  const cli = join(directory, "node_modules/.bin/codex");
  assert.equal(
    execFileSync(cli, ["--version"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    }).trim(),
    `codex-cli ${dependencies["@openai/codex"]}`,
  );
  console.log(
    `Sandbox install took ${Math.round(performance.now() - start)} ms`,
  );
  environment.LUX_SANDBOX_CLI = cli;
}
if (checkedBrowserBuild) environment.LUX_CI_PRODUCTION_BUILD = "true";
// Fixtures own their disposable connection strings. Never inherit the local
// control server's dedicated runtime or migration credentials into test workers.
delete environment.LUX_RUNTIME_DATABASE_URL;
delete environment.LUX_MIGRATION_DATABASE_URL;
// A nested Node test context must never turn this real test command into a no-op.
delete environment.NODE_TEST_CONTEXT;
// The scheduler owns these controls. Nested runner fixtures must not inherit
// their parent's shard, case expansion, or worker-image preparation mode.
for (const key of [
  "LUX_TEST_SHARD",
  "LUX_TEST_SHARDS",
  "LUX_BROWSER_SHARD",
  "LUX_BROWSER_SHARDS",
  "LUX_CI_CASES",
  "LUX_CI_PARTITION_COUNTS",
  "LUX_CI_UI_SCOPE",
  "LUX_CI_IMAGE_REGISTRY",
  "LUX_CI_WAIT_FOR_BUILD",
  "LUX_CI_COLD_CACHE",
  "LUX_CI_DIAGNOSTIC",
  "LUX_CI_SHARED_BROWSER_BUILD",
])
  delete environment[key];
if (kind === "unit") {
  delete environment.LUX_CI_PRODUCTION_BUILD;
  delete environment.LUX_CI_SLOTS;
}
// Chromium's new way to take a picture can fail on a page that works.
// https://github.com/microsoft/playwright/issues/44327
environment.PLAYWRIGHT_LEGACY_SCREENSHOT = "1";
// Test processes load the same modules. Compile each one once for the suite.
environment.NODE_COMPILE_CACHE ??= resolve(".cache/node-compile");

// An explicit suite command takes precedence over environment defaults.
const requestedConcurrency = Number(
  concurrencyOptions[0]?.slice("--concurrency=".length) ??
    process.env.LUX_TEST_CONCURRENCY ??
    Math.min(2, availableParallelism()),
);
assert(
  Number.isInteger(requestedConcurrency) &&
    requestedConcurrency >= 1 &&
    requestedConcurrency <= 8,
  "Test concurrency must be between one and eight.",
);
// Unit files that fall back to DATABASE_URL share one database and block each
// other's locks, so they take turns. With no database there is nothing to share.
const concurrency =
  kind === "unit" &&
  !environment.LUX_TEST_DATABASE_URL &&
  environment.DATABASE_URL
    ? 1
    : delegated.length || kind === "browser-unit"
      ? Math.min(2, requestedConcurrency)
      : requestedConcurrency;
const namespace = `lux_test_ci_${randomBytes(8).toString("hex")}_`;
assert(
  kind !== "hosted" || environment.LUX_TEST_DATABASE_URL,
  "Hosted browser checks require a disposable database.",
);
const isolated =
  ["unit", "hosted"].includes(kind) &&
  Boolean(environment.LUX_TEST_DATABASE_URL);
if (isolated) {
  assert.match(
    new URL(environment.LUX_TEST_DATABASE_URL).pathname,
    /^\/lux_test_[a-z0-9_]+$/,
  );
  environment.LUX_TEST_DATABASE_NAMESPACE = namespace;
  environment.LUX_TEST_DATABASE_FILES = JSON.stringify(
    executableFiles.map((file) => resolve(file)),
  );
}
const cancellation = new AbortController();
let interrupted = false;
const stop = () => {
  interrupted = true;
  cancellation.abort();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
let code = 0;
let databasesRemoved = !isolated;
const failedTests = [];
const diagnostic = () => ({
  sourceSha,
  seed,
  files,
  concurrency,
  failedTests,
  databasesRemoved,
});
const recordFailure = (failure) => {
  if (failedTests.length < 100)
    failedTests.push({
      file: failure.file,
      name: String(failure.name)
        .replace(/\p{Cc}/gu, " ")
        .slice(0, 200),
    });
  // Preserve failures even if a later timeout prevents the final receipt.
  // Store test identities, never exception payloads or connection strings.
  writeFileSync(
    `test-results/failures-${kind}.json`,
    JSON.stringify(diagnostic()) + "\n",
  );
};
// Unit tests run with Bun, except the files that check Node itself. Those take
// one of the workers. Browser and hosted checks are Node programs, not tests.
const bunFiles =
  kind === "unit"
    ? orderedFiles.filter((file) => !nodeTestFiles.includes(file))
    : [];
const nodeFiles = orderedFiles.filter((file) => !bunFiles.includes(file));
const bothRunners = bunFiles.length > 0 && nodeFiles.length > 0;
// Bun picks its own file order, so a long file can start last and leave the
// machine waiting for it alone. The long files are less than half of the work and
// get half of the workers, so they end first. The few Node files end long before.
// Each Bun run replaces the coverage report, so a run with coverage stays whole.
const longFiles = bunFiles.filter((file) => executionDurations[file] >= 15_000);
const longWorkers = Math.floor(concurrency / 2);
const bunGroups =
  isolated &&
  environment.LUX_FEEDBACK_COVERAGE !== "1" &&
  longWorkers > 0 &&
  longFiles.length > 0 &&
  longFiles.length < bunFiles.length
    ? [
        {
          files: bunFiles.filter((file) => !longFiles.includes(file)),
          concurrency: concurrency - longWorkers,
          report: "test-results/suite-unit-bun.xml",
        },
        {
          files: longFiles,
          concurrency: longWorkers,
          report: "test-results/suite-unit-bun-long.xml",
        },
      ]
    : [
        {
          files: bunFiles,
          concurrency,
          report: "test-results/suite-unit-bun.xml",
        },
      ];
let bunDurations = [];
const bunRun = async () => {
  const runs = await Promise.allSettled(
    bunGroups.map(async (group) => {
      const status = await runBunTests({
        ...group,
        seed,
        env: environment,
        signal: cancellation.signal,
        rejectSkips: release,
        onFailure: recordFailure,
      });
      code ||= status && 1;
      return bunTestDurations(group.report, group.files, release);
    }),
  );
  // Both have stopped by now, so nothing still uses the databases.
  for (const run of runs) if (run.status === "rejected") throw run.reason;
  bunDurations = runs.flatMap((run) => run.value);
};
let bunFinished = Promise.resolve();
try {
  if (bunFiles.length) {
    delete process.env.NODE_TEST_CONTEXT;
    for (const name of ["bun", "bun-long"])
      rmSync(`test-results/suite-unit-${name}.xml`, { force: true });
    bunFinished = bunRun();
    // It is awaited below, after the Node files. Until then a rejection must not
    // stop this process, or the clean-up and the report would be lost.
    bunFinished.catch(() => {});
    // Files that share one database take turns, so the runners do as well.
    if (concurrency === 1) await bunFinished;
  }
  if (nodeFiles.length) {
    delete process.env.NODE_TEST_CONTEXT;
    const stream = run({
      files: nodeFiles,
      concurrency: bothRunners ? 1 : concurrency,
      timeout: kind === "unit" ? 60000 : 600000,
      signal: cancellation.signal,
      env: environment,
      // Randomize tests inside each isolated child, without serializing the
      // parent scheduler. The explicit inventory retains its shuffled order.
      execArgv: [
        // A test that waits for the app must not hold a slot.
        ...(environment.LUX_CI_APP_READY
          ? ["--import", join(import.meta.dirname, "ci-app-preload.mjs")]
          : []),
        // Unit files are light, and their time limit would include the wait.
        ...(environment.LUX_CI_SLOTS
          ? ["--import", join(import.meta.dirname, "ci-slot-preload.mjs")]
          : []),
        "--import",
        join(import.meta.dirname, "../test/offline-openai.ts"),
        "--import",
        join(import.meta.dirname, "test-playwright-polling.mjs"),
        ...(isolated
          ? ["--import", join(import.meta.dirname, "test-database.mjs")]
          : []),
        `--test-random-seed=${seed}`,
      ],
    });
    const taskFile = (data) =>
      data.file &&
      tasks.find((task, index) =>
        [task.file, executableFiles[index]].some(
          (file) => resolve(file) === resolve(data.file),
        ),
      )?.file;
    stream.on("test:pass", (data) => {
      if (!release || data.skip === undefined || data.skip === false) return;
      code = 1;
      const file = taskFile(data) || null;
      console.error("Skipped release test", file, data.name);
      recordFailure({ file, name: `skipped: ${data.name}` });
    });
    stream.on("test:fail", (data) => {
      code ||= 1;
      const file = taskFile(data);
      if (
        !["cancelledByParent", "testAborted"].includes(
          data.details.error?.failureType,
        )
      )
        recordFailure({ file: file || null, name: data.name });
      // Keep the actual assertion when a later job timeout prevents reporters
      // from writing their final summary and XML.
      console.error(data.details.error);
    });
    const xml = createWriteStream(
      `test-results/${kind === "browser" && explicitFiles.length ? "browser" : `suite-${kind}`}.xml`,
    );
    const timing = createWriteStream(`test-results/durations-${kind}.json`);
    const reports = [
      [spec, process.stdout],
      [junit, xml],
      [durations, timing],
    ].map(([reporter, destination]) => {
      const report = compose(stream, reporter);
      report.pipe(destination, { end: destination !== process.stdout });
      return finished(report);
    });
    await Promise.all([...reports, finished(xml), finished(timing)]);
  }
  await bunFinished;
  if (bunFiles.length) {
    const path = "test-results/durations-unit.json";
    const node = nodeFiles.length
      ? JSON.parse(readFileSync(path, "utf8")).files
      : [];
    writeFileSync(
      path,
      JSON.stringify(
        {
          sourceSha,
          workflowSha: process.env.GITHUB_SHA || null,
          files: [...node, ...bunDurations],
        },
        null,
        2,
      ) + "\n",
    );
  }
  if (interrupted) code = 130;
} catch (error) {
  if (!interrupted) console.error(error);
  code = interrupted ? 130 : 1;
  cancellation.abort();
  await bunFinished.catch(() => {});
} finally {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  if (isolated) {
    const admin = new Pool({
      connectionString: environment.LUX_TEST_DATABASE_URL,
      max: 1,
    });
    try {
      // A stopped file may have left the server still creating its database,
      // which would appear after the list below was read.
      const { rows: creating } = await admin.query(
        "SELECT pg_terminate_backend(pid, 10000) AS ended FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND state = 'active' AND query ILIKE 'CREATE DATABASE%' AND strpos(query, $1) > 0",
        [namespace],
      );
      assert(
        creating.every(({ ended }) => ended),
        "A test database is still being created.",
      );
      const { rows } = await admin.query(
        "SELECT datname FROM pg_database WHERE starts_with(datname, $1)",
        [namespace],
      );
      for (const { datname } of rows) {
        assert.match(datname, /^lux_test_ci_[a-f0-9]{16}_[a-f0-9]{16}$/);
        // A stopping test file may have just removed its own.
        await admin.query(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`);
      }
      databasesRemoved = true;
    } catch (error) {
      console.error(error);
      code = 1;
    } finally {
      await admin.end();
    }
  }
}
writeFileSync(
  `test-results/suite-${kind}.json`,
  JSON.stringify(
    {
      files,
      tasks: tasks.map((task) => task.id),
      taskInventory,
      inventory,
      delegated,
      shard,
      sourceSha,
      workflowSha: process.env.GITHUB_SHA || null,
      seed,
      failedTests,
      executionOrder: orderedFiles,
      cores: availableParallelism(),
      concurrency,
      databasesRemoved,
      elapsedMs: performance.now() - started,
      passed: code === 0,
    },
    null,
    2,
  ) + "\n",
);
process.exitCode = code;
