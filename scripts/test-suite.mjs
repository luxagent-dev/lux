import assert from "node:assert/strict";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { spawn } from "node:child_process";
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
  BigInt(process.env.LUX_TEST_SEED || process.env.GITHUB_RUN_ID || Date.now()) %
    4294967296n,
);
// Node 24's native randomization serializes test files. Shuffle the inventory
// ourselves so replayable file order and bounded process parallelism coexist.
let randomState = seed;
const orderedFiles = [...files];
for (let index = orderedFiles.length - 1; index > 0; index--) {
  randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
  const next = randomState % (index + 1);
  [orderedFiles[index], orderedFiles[next]] = [
    orderedFiles[next],
    orderedFiles[index],
  ];
}
const started = performance.now();
const environment = { ...process.env };
// A nested Node test context must never turn this real test command into a no-op.
delete environment.NODE_TEST_CONTEXT;
const requestedConcurrency = Number(
  process.env.LUX_TEST_CONCURRENCY || Math.min(2, availableParallelism()),
);
assert(
  Number.isInteger(requestedConcurrency) &&
    requestedConcurrency >= 1 &&
    requestedConcurrency <= 8,
  "Test concurrency must be between one and eight.",
);
const concurrency =
  kind === "unit" && !environment.LUX_TEST_DATABASE_URL
    ? 1
    : requestedConcurrency;
const namespace = `lux_test_ci_${randomBytes(8).toString("hex")}_`;
const isolated = kind === "unit" && Boolean(environment.LUX_TEST_DATABASE_URL);
if (isolated) {
  assert.match(
    new URL(environment.LUX_TEST_DATABASE_URL).pathname,
    /^\/lux_test_[a-z0-9_]+$/,
  );
  environment.LUX_TEST_DATABASE_NAMESPACE = namespace;
}
let child;
let interrupted = false;
const stop = () => {
  interrupted = true;
  child?.kill("SIGTERM");
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
let code = 0;
let databasesRemoved = !isolated;
try {
  if (files.length)
    code = await new Promise((resolve, reject) => {
      child = spawn(
        process.execPath,
        [
          "--import",
          join(import.meta.dirname, "../test/offline-openai.ts"),
          ...(isolated
            ? ["--import", join(import.meta.dirname, "test-database.mjs")]
            : []),
          "--test",
          // Database locks are isolated per file before parallel execution.
          `--test-concurrency=${concurrency}`,
          `--test-timeout=${kind === "unit" ? 60000 : 600000}`,
          "--test-reporter=spec",
          "--test-reporter-destination=stdout",
          "--test-reporter=junit",
          `--test-reporter-destination=test-results/${kind === "browser" && explicitFiles.length ? "browser" : `suite-${kind}`}.xml`,
          `--test-reporter=${join(import.meta.dirname, "test-report.mjs")}`,
          `--test-reporter-destination=test-results/durations-${kind}.json`,
          ...orderedFiles,
        ],
        { stdio: "inherit", env: environment },
      );
      child.once("error", reject);
      child.once("exit", (status) =>
        resolve(interrupted ? 130 : (status ?? 1)),
      );
    });
} catch (error) {
  console.error(error);
  code = 1;
} finally {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  if (isolated) {
    const admin = new Pool({
      connectionString: environment.LUX_TEST_DATABASE_URL,
      max: 1,
    });
    try {
      const { rows } = await admin.query(
        "SELECT datname FROM pg_database WHERE starts_with(datname, $1)",
        [namespace],
      );
      for (const { datname } of rows) {
        assert.match(datname, /^lux_test_ci_[a-f0-9]{16}_[a-f0-9]{16}$/);
        await admin.query(`DROP DATABASE ${datname} WITH (FORCE)`);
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
      sourceSha: process.env.GITHUB_SHA || null,
      seed,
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
