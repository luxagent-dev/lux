import { spawn } from "node:child_process";
import { checkedSourceSha } from "./checked-source.mjs";

const sourceSha = checkedSourceSha();

const engine = process.env.LUX_CONTAINER_ENGINE || "podman";
if (!["podman", "docker"].includes(engine))
  throw new Error("LUX_CONTAINER_ENGINE must be podman or docker.");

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

for (const [command, args, environment] of commands) {
  const code = await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: "inherit",
      env: { ...process.env, ...environment },
    });
    child.once("error", reject);
    child.once("exit", (value) => resolve(value ?? 1));
  });
  if (code) process.exit(code);
}
