import { spawnSync } from "node:child_process";

const required = [1, 5, 0];

// Runs one of Bun's built-in tools. An older Bun without the tool would run the
// package script of the same name instead, which would call itself forever.
export function runBun(tool, args) {
  const probe = spawnSync("bun", ["--version"], { encoding: "utf8" });
  if (probe.status !== 0) {
    console.error(
      `bun is required for \`${tool}\`. Install bun ${required.join(".")} or later: https://bun.sh`,
    );
    process.exit(1);
  }
  const version = probe.stdout.trim();
  const current = version.split(/[.-]/).slice(0, 3).map(Number);
  const older = required.some((part, i) => {
    const earlier = required.slice(0, i).every((p, j) => p === current[j]);
    return earlier && (current[i] ?? 0) < part;
  });
  if (older) {
    console.error(
      `bun ${version} is too old for \`bun ${tool}\`. Upgrade to bun ${required.join(".")} or later (\`bun upgrade\`).`,
    );
    process.exit(1);
  }
  const result = spawnSync("bun", [tool, "--no-script", ...args], {
    stdio: "inherit",
  });
  process.exit(result.status ?? 1);
}
