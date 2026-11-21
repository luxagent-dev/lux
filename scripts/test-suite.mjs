import assert from "node:assert/strict";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { availableParallelism } from "node:os";
const kind = process.argv[2];
assert(["unit", "browser"].includes(kind));
const explicitFiles = process.argv.slice(3);
const files = explicitFiles.length
  ? explicitFiles
  : JSON.parse(
      readFileSync(
        process.env.LUX_TEST_PLAN || "test-results/ci-plan.json",
        "utf8",
      ),
    )[kind];
assert(
  Array.isArray(files) &&
    files.every((path) => /^test\/[\w-]+(?:\.test)?\.ts$/.test(path)),
);
mkdirSync("test-results", { recursive: true });
const seed = Number(
  BigInt(process.env.GITHUB_RUN_ID || Date.now()) % 4294967296n,
);
const started = performance.now();
const environment = { ...process.env };
// A nested Node test context must never turn this real test command into a no-op.
delete environment.NODE_TEST_CONTEXT;
let code = 0;
try {
  if (files.length)
    execFileSync(
      process.execPath,
      [
        "--import",
        "./test/offline-openai.ts",
        "--test",
        // Database fixtures share advisory locks; browser fixtures are independent.
        `--test-concurrency=${kind === "unit" ? 1 : availableParallelism()}`,
        `--test-random-seed=${seed}`,
        `--test-timeout=${kind === "unit" ? 60000 : 600000}`,
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
        "--test-reporter=junit",
        `--test-reporter-destination=test-results/${kind === "browser" && explicitFiles.length ? "browser" : `suite-${kind}`}.xml`,
        `--test-reporter=${join(import.meta.dirname, "test-report.mjs")}`,
        `--test-reporter-destination=test-results/durations-${kind}.json`,
        ...files,
      ],
      { stdio: "inherit", env: environment },
    );
} catch (error) {
  code = error.status || 1;
}
writeFileSync(
  `test-results/suite-${kind}.json`,
  JSON.stringify(
    {
      files,
      sourceSha: process.env.GITHUB_SHA || null,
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
