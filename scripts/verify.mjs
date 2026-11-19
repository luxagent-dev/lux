import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { checkedSourceSha } from "./checked-source.mjs";

const sourceSha = checkedSourceSha();

const engine = process.env.LUX_CONTAINER_ENGINE || "podman";
if (engine !== "podman")
  throw new Error("LUX_CONTAINER_ENGINE must be podman.");

const commands = [
  ["node", ["--env-file-if-exists=.env", "scripts/doctor.ts", "--verify"]],
  [
    "node",
    ["--env-file-if-exists=.env", "scripts/migrate.ts"],
    { DATABASE_URL: process.env.LUX_TEST_DATABASE_URL },
  ],
  ["npm", ["run", "format:check"]],
  ["npm", ["run", "check"]],
  ["npm", ["test"]],
  ["npm", ["run", "build"]],
  ["npm", ["run", "build:local"]],
  ["npm", ["run", "test:browser"]],
  ["node", ["test/traces-browser.ts"]],
  ["npm", ["run", "test:hosted-browser"]],
  [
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
  ],
];

const stages = [];
await mkdir("test-results", { recursive: true });
for (const [command, args, environment] of commands) {
  const startedAt = new Date().toISOString();
  const start = performance.now();
  if (process.env.GITHUB_ACTIONS)
    console.log(`::group::${command} ${args.join(" ")}`);
  let code = 1;
  try {
    code = await new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        stdio: "inherit",
        env: { ...process.env, ...environment },
      });
      child.once("error", reject);
      child.once("exit", (value) => resolve(value ?? 1));
    });
  } catch (error) {
    console.error(error);
  } finally {
    stages.push({
      command,
      args,
      startedAt,
      elapsedMs: performance.now() - start,
      exitCode: code,
    });
    await writeFile(
      "test-results/verification.json",
      JSON.stringify({ sourceSha, stages }, null, 2) + "\n",
    );
    if (process.env.GITHUB_ACTIONS) console.log("::endgroup::");
  }
  if (code) process.exit(code);
}
