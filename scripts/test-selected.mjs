import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { availableParallelism } from "node:os";
const kind = process.argv[2];
assert(["unit", "browser"].includes(kind));
const plan = JSON.parse(
  readFileSync(
    process.env.LUX_TEST_PLAN || "test-results/ci-plan.json",
    "utf8",
  ),
);
const files = plan[kind];
assert(
  Array.isArray(files) &&
    files.every((path) => /^test\/[\w-]+(?:\.test)?\.ts$/.test(path)),
);
mkdirSync("test-results", { recursive: true });
const seed = Number(
  BigInt(process.env.GITHUB_RUN_ID || Date.now()) % 4294967296n,
);
const started = performance.now();
let code = 0;
try {
  if (files.length)
    execFileSync(
      process.execPath,
      [
        "--test",
        `--test-concurrency=${availableParallelism()}`,
        `--test-random-seed=${seed}`,
        "--test-timeout=600000",
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
        "--test-reporter=junit",
        `--test-reporter-destination=test-results/selected-${kind}.xml`,
        ...files,
      ],
      { stdio: "inherit" },
    );
} catch (error) {
  code = error.status || 1;
}
writeFileSync(
  `test-results/selected-${kind}.json`,
  JSON.stringify(
    {
      files,
      seed,
      cores: availableParallelism(),
      elapsedMs: performance.now() - started,
      passed: code === 0,
    },
    null,
    2,
  ) + "\n",
);
process.exitCode = code;
