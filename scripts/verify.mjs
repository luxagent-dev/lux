import { spawn } from "node:child_process";

const engine = process.env.LUX_CONTAINER_ENGINE || "podman";
if (!["podman", "docker"].includes(engine))
  throw new Error("LUX_CONTAINER_ENGINE must be podman or docker.");

const commands = [
  ["node", ["--env-file-if-exists=.env", "scripts/doctor.ts", "--verify"]],
  ["npm", ["run", "format:check"]],
  ["npm", ["run", "check"]],
  ["npm", ["test"]],
  ["npm", ["run", "build"]],
  ["npm", ["run", "build:local"]],
  ["npm", ["run", "test:browser"]],
  ["npm", ["run", "test:hosted-browser"]],
  [engine, ["build", "-f", "Dockerfile.worker", "-t", "lux-worker:test", "."]],
];

for (const [command, args] of commands) {
  const code = await new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (value) => resolve(value ?? 1));
  });
  if (code) process.exit(code);
}
