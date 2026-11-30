import { spawnSync } from "node:child_process";

const required = [1, 4, 5];
const probe = spawnSync("bun", ["--version"], { encoding: "utf8" });
if (probe.status !== 0) {
  console.error(
    "bun is required for `check`. Install bun 1.4.5 or later: https://bun.sh",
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
    `bun ${version} has no built-in \`bun check\`. Upgrade to bun ${required.join(".")} or later (\`bun upgrade\`).`,
  );
  process.exit(1);
}
const result = spawnSync(
  "bun",
  ["check", "--no-script", ...process.argv.slice(2)],
  { stdio: "inherit" },
);
process.exit(result.status ?? 1);
