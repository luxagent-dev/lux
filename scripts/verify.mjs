import { spawn } from "node:child_process";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { openSync, closeSync } from "node:fs";
import { checkedSourceSha } from "./checked-source.mjs";

const sourceSha = checkedSourceSha();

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
const checks = [
  ["bun", ["run", "lint"]],
  ["bun", ["run", "format:check"]],
  ["bun", ["run", "check"]],
  ["bun", ["run", "test"]],
  ["bun", ["run", "build"]],
  ["bun", ["run", "build:local"]],
  ["bun", ["run", "test:browser"]],
  ["node", ["test/traces-browser.ts"]],
  ["bun", ["run", "test:hosted-browser"]],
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
    console.log(`::group::${command} ${args.join(" ")}`);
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
    const snapshot = JSON.stringify({ sourceSha, stages }, null, 2) + "\n";
    receiptWrites = receiptWrites.then(() =>
      writeFile("test-results/verification.json", snapshot),
    );
    await receiptWrites;
    if (!logPath && process.env.GITHUB_ACTIONS) console.log("::endgroup::");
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
let lanes = [];
try {
  // Both lanes require a healthy disposable database. The worker context contains
  // only package files and src; tests and web builds do not change those inputs.
  await sequence(preflight);
  if (!failureCode) {
    lanes = [sequence(checks), run(worker, "test-results/worker-build.log")];
    await Promise.all(lanes);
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
