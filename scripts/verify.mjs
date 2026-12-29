import { spawn, execFileSync } from "node:child_process";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { openSync, closeSync } from "node:fs";
import { checkedSourceSha } from "./checked-source.mjs";
import { reuseProductionBuild } from "./ci-production-build.mjs";
import { unitBrowserFiles, runtimeBrowserFiles } from "./ci-browser-lanes.mjs";

const sourceSha = checkedSourceSha();
const suite = process.argv[2] || "all";
const localWorker = process.argv.includes("--local-worker");
if (
  ![
    "all",
    "core",
    "runtime",
    "unit",
    "browser",
    "hosted",
    "worker",
    "services",
    "integration",
  ].includes(suite)
)
  throw new Error("Unknown validation suite.");
if (localWorker && ["browser", "unit"].includes(suite))
  throw new Error("Use --local-worker with all, core, or runtime.");

// A hosted job can also run one part of the unit tests, such as "2/2". They do
// not need the app, so they use the time until it is built.
const unitPart = suite === "hosted" ? process.env.LUX_UNIT_SHARD : "";
const [unitShard, unitShards] = (unitPart || "1/1").split("/").map(Number);
if (!(unitShard >= 1 && unitShard <= unitShards))
  throw new Error("LUX_UNIT_SHARD must name one part, such as 2/2.");

const engine = process.env.LUX_CONTAINER_ENGINE || "podman";
if (engine !== "podman")
  throw new Error("LUX_CONTAINER_ENGINE must be podman.");

const preflight = [
  ["node", ["--env-file-if-exists=.env", "scripts/doctor.ts", "--verify"]],
  [
    "node",
    ["--env-file-if-exists=.env", "scripts/migrate.ts"],
    { DATABASE_URL: process.env.LUX_TEST_DATABASE_URL },
  ],
];
// Every lane is mandatory; build and memory dependencies stay explicit.
const quality = [
  ["bun", ["run", "lint"]],
  ["bun", ["run", "format:check"]],
  ["bun", ["run", "check"]],
];
const tests = ["bun", ["run", "test"]];
const hosted = [
  ["bun", ["run", "build"]],
  ["bun", ["run", "test:hosted-browser"]],
];
const browser = [
  ["bun", ["run", "build:local"]],
  [
    "bun",
    [
      "run",
      "test:browser",
      ...(process.env.LUX_CI_REVIEW_CLI_LANE === "unit"
        ? ["--split-lanes"]
        : []),
    ],
  ],
  ["bun", ["run", "test:ui"]],
  ...(process.env.LUX_CI_TRACE_LANE === "unit"
    ? []
    : [["node", ["test/traces-browser.ts"]]]),
];
const worker = [
  engine,
  [
    "build",
    ...(sourceSha
      ? ["--label", `org.opencontainers.image.revision=${sourceSha}`]
      : []),
    ...(process.env.LUX_WORKER_PLATFORM
      ? ["--platform", process.env.LUX_WORKER_PLATFORM]
      : []),
    "-f",
    "Dockerfile.worker",
    "-t",
    process.env.LUX_WORKER_IMAGE_TAG || "lux-worker:test",
    ".",
  ],
];

const stages = [];
const active = new Set();
let failureCode = 0;
let receiptWrites = Promise.resolve();
await mkdir("test-results", { recursive: true });

function signalTask(task, signal) {
  if (!task.child?.pid) return;
  try {
    if (process.platform === "win32") task.child.kill(signal);
    else process.kill(-task.child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") console.error(error);
  }
}
function cancel() {
  for (const task of active) {
    if (task.state !== "running" || !task.child.pid) continue;
    task.state = "cancelling";
    signalTask(task, "SIGTERM");
    task.timer = setTimeout(() => {
      if (active.has(task)) signalTask(task, "SIGKILL");
    }, 1000);
    task.timer.unref();
  }
}
function fail(code) {
  failureCode ||= code;
  cancel();
}
const interrupt = () => fail(130);
const terminate = () => fail(143);
process.once("SIGINT", interrupt);
process.once("SIGTERM", terminate);

async function run([command, args, environment], logPath) {
  if (failureCode) return;
  const startedAt = new Date().toISOString();
  const start = performance.now();
  if (!logPath && process.env.GITHUB_ACTIONS)
    console.log(`Starting ${command} ${args.join(" ")}`);
  const fd = logPath ? openSync(logPath, "w") : null;
  const task = { state: "running", child: null, timer: null };
  let exitCode = 1;
  let signal = null;
  try {
    exitCode = await new Promise((resolve, reject) => {
      task.child = spawn(command, args, {
        stdio: fd === null ? "inherit" : ["ignore", fd, fd],
        env: { ...process.env, ...environment },
        detached: process.platform !== "win32",
      });
      active.add(task);
      task.child.once("error", reject);
      task.child.once("exit", (code, cause) => {
        signal = cause;
        resolve(code ?? 1);
      });
    });
  } catch (error) {
    console.error(error);
  } finally {
    active.delete(task);
    if (task.timer) clearTimeout(task.timer);
    if (fd !== null) closeSync(fd);
    const state =
      exitCode === 0
        ? "passed"
        : task.state === "cancelling"
          ? "cancelled"
          : "failed";
    if (state === "failed") {
      signalTask(task, "SIGKILL");
      fail(exitCode);
    }
    stages.push({
      command,
      args,
      startedAt,
      elapsedMs: performance.now() - start,
      exitCode,
      state,
      signal,
      ...(logPath ? { logPath } : {}),
    });
    const snapshot =
      JSON.stringify({ sourceSha, suite, stages }, null, 2) + "\n";
    receiptWrites = receiptWrites.then(() =>
      writeFile("test-results/verification.json", snapshot),
    );
    await receiptWrites;
  }
  if (exitCode) {
    if (logPath) process.stderr.write(await readFile(logPath, "utf8"));
    throw new Error(
      `${command} ${args.join(" ")} ${task.state === "cancelling" ? "cancelled" : "failed"} (${exitCode}).`,
    );
  }
}
async function sequence(list) {
  for (const command of list) {
    if (failureCode) return;
    await run(command);
  }
}
async function checkedApplication() {
  if (process.env.LUX_CI_WAIT_FOR_BUILD === "true")
    await sequence([
      ["node", ["scripts/ci-artifact.mjs", "app"]],
      ["node", ["scripts/ci-production-build.mjs", "restore"]],
    ]);
  if (failureCode) throw Error("Checked application preparation failed.");
  return reuseProductionBuild();
}
async function workerLane(prerequisite) {
  if (process.env.LUX_CI_IMAGE_REGISTRY === "true") {
    await Promise.all([
      suite === "services" ? checkedApplication() : Promise.resolve(),
      (async () => {
        if (process.env.LUX_CI_WAIT_FOR_WORKER === "true")
          await run(["node", ["scripts/ci-artifact.mjs", "worker"]]);
        await run(
          ["node", ["scripts/ci-images.mjs", "load-worker"]],
          "test-results/worker-build.log",
        );
        if (!failureCode && suite !== "services") {
          const image = execFileSync(
            engine,
            [
              "image",
              "inspect",
              "--format",
              "{{.Id}}",
              process.env.LUX_WORKER_IMAGE_TAG || "lux-worker:test",
            ],
            { encoding: "utf8" },
          ).trim();
          await run([
            "node",
            [
              suite === "integration"
                ? "scripts/ci-worker-cases.mjs"
                : "test/local-infrastructure.ts",
            ],
            { LUX_RUNTIME: "local", LUX_WORKER_IMAGE: image },
          ]);
        }
      })(),
    ]);
    return;
  }
  let cached = false;
  if (process.env.LUX_CI_PRODUCTION_BUILD === "true") {
    try {
      cached =
        JSON.parse(await readFile("test-results/ci-worker-cache.json", "utf8"))
          .state === "validated";
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  await run(
    cached
      ? [
          "node",
          [
            "scripts/ci-worker-cache.mjs",
            "load",
            process.env.LUX_WORKER_IMAGE_TAG || "lux-worker:test",
          ],
        ]
      : worker,
    "test-results/worker-build.log",
  );
  if (cached) {
    const result = JSON.parse(
      await readFile("test-results/ci-worker-cache.json", "utf8"),
    );
    if (result.sourceSha !== sourceSha)
      throw new Error("The worker cache source changed.");
    if (result.state === "miss" && result.reason === "incomplete-import")
      await run(worker);
    else if (result.state !== "loaded")
      throw new Error("The worker cache did not complete loading.");
  }
  if (failureCode || !localWorker) return;
  // Combined local gates retain their memory ordering. The dedicated runtime
  // job has no unit tests and its native fixture owns an isolated schema.
  const image = execFileSync(
    engine,
    [
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      process.env.LUX_WORKER_IMAGE_TAG || "lux-worker:test",
    ],
    { encoding: "utf8", timeout: 10000 },
  ).trim();
  const archive =
    process.env.LUX_CI_WORKER_EXPORT === "true"
      ? run([
          engine,
          ["save", "--format", "oci-archive", "-o", "worker.oci", image],
        ])
      : Promise.resolve();
  const nativeChecks = (async () => {
    await prerequisite;
    if (failureCode) return;
    // This fixture owns an isolated schema and only consumes the worker image.
    // Service-restart checks stay in local.ts after every lane has completed.
    await run([
      "node",
      ["test/local-infrastructure.ts"],
      { LUX_RUNTIME: "local", LUX_WORKER_IMAGE: image },
    ]);
  })();
  // These browser fixtures own separate local apps and data. Start after image
  // loading releases its memory; hosted/native fixtures can finish alongside
  // them instead of leaving the existing runtime job idle during browser waits.
  const browserChecks =
    suite === "runtime" && process.env.LUX_CI_REVIEW_CLI_LANE === "unit"
      ? sequence([
          ["bun", ["run", "build:local"]],
          [
            "node",
            [
              "scripts/test-suite.mjs",
              "browser-unit",
              "--concurrency=2",
              ...runtimeBrowserFiles,
            ],
          ],
        ])
      : Promise.resolve();
  // Every lane must finish. run() cancels sibling process groups and preserves
  // the first failure, including a failed independent browser fixture.
  await Promise.all([archive, nativeChecks, browserChecks]);
  if (process.env.LUX_CI_WORKER_EXPORT === "true" && !failureCode)
    await writeFile(
      "test-results/prepared-worker.json",
      JSON.stringify({ sha: sourceSha, image }),
    );
}
let lanes = [];
try {
  // All lanes require a healthy disposable database. The worker context contains
  // only package files and src; tests and web builds do not change those inputs.
  await sequence(preflight);
  if (!failureCode) {
    if (["hosted", "integration"].includes(suite)) {
      const prepared =
        process.env.LUX_CI_PRODUCTION_BUILD === "true"
          ? checkedApplication()
          : run(hosted[0]);
      lanes.push(prepared.then(() => sequence(hosted.slice(1))));
    }
    if (unitPart)
      lanes.push(
        run([
          ...tests,
          {
            LUX_TEST_SHARD: String(unitShard),
            LUX_TEST_SHARDS: String(unitShards),
            LUX_TEST_CONCURRENCY: "3",
          },
        ]),
      );
    if (["worker", "services", "integration"].includes(suite))
      lanes.push(workerLane(Promise.resolve()));
    if (["all", "core", "runtime"].includes(suite)) {
      const productionBuild =
        process.env.LUX_CI_PRODUCTION_BUILD === "true"
          ? checkedApplication().then((receipt) => {
              stages.push({
                command: "checked-production-build",
                args: [],
                state: "passed",
                exitCode: 0,
                sourceSha: receipt.sha,
                runId: receipt.runId,
                runAttempt: receipt.runAttempt,
                reused: true,
              });
            })
          : run(hosted[0]);
      const hostedChecks = productionBuild.then(() =>
        sequence(hosted.slice(1)),
      );
      lanes.push(
        ...quality.map((check) => run(check)),
        ...(suite === "runtime" ? [] : [run(tests)]),
        hostedChecks,
        workerLane(suite === "runtime" ? productionBuild : hostedChecks),
      );
    }
    if (suite === "unit") {
      if (
        process.env.LUX_CI_TRACE_LANE === "unit" ||
        process.env.LUX_CI_REVIEW_CLI_LANE === "unit"
      )
        await run(["bun", ["run", "build:local"]]);
      lanes.push(
        run(tests),
        sequence([
          ...(process.env.LUX_CI_TRACE_LANE === "unit"
            ? [["node", ["test/traces-browser.ts"]]]
            : []),
          ...(process.env.LUX_CI_REVIEW_CLI_LANE === "unit"
            ? [
                [
                  "node",
                  [
                    "scripts/test-suite.mjs",
                    "browser-unit",
                    "--concurrency=2",
                    ...unitBrowserFiles,
                  ],
                ],
                ["node", ["test/review-browser.ts", "--cli-only"]],
              ]
            : []),
        ]),
      );
    }
    if (suite === "browser") lanes.push(sequence(browser));
    await Promise.all(lanes);
    if (suite === "all" && !failureCode) {
      // Keep the complete single-host command within the same CPU budget as
      // the isolated CI jobs. Core work must not starve browser assertions.
      const browserLane = sequence(browser);
      lanes.push(browserLane);
      await browserLane;
    }
  }
} catch (error) {
  fail(failureCode || 1);
  console.error(error.message);
} finally {
  await Promise.allSettled(lanes);
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", terminate);
}
process.exitCode = failureCode;
