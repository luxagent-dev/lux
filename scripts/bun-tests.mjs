import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

// These files depend on Node behavior or APIs:
// - module hooks that Bun does not have (markdown-paths, repair-fork, unknown-api-address);
// - what fetch does when a server drops a reused connection (worker-lifecycle);
// - V8's wording of a JSON error (autonomous-findings);
// - the Node version that a production build records (verify-parallel).
export const nodeTestFiles = [
  "test/autonomous-findings.test.ts",
  "test/markdown-paths.test.ts",
  "test/repair-fork.test.ts",
  "test/unknown-api-address.test.ts",
  "test/verify-parallel.test.ts",
  "test/worker-lifecycle.test.ts",
];

// Runs unit test files with `bun test`. Every file gets fresh modules, globals
// and environment, and runs its tests in a seeded random order.
/** @param {{files: string[], concurrency: number, seed: number, env: NodeJS.ProcessEnv, signal: AbortSignal, report: string, rejectSkips: boolean, onFailure: (failure: {file: string | null, name: string}) => void}} options */
export async function runBunTests({
  files,
  concurrency,
  seed,
  env,
  signal,
  report,
  rejectSkips,
  onFailure,
}) {
  const child = spawn(
    "bun",
    [
      // Bun reads .env by itself. Tests must never reach the services it names.
      "--no-env-file",
      "test",
      // Lets the preload see whether a finished file left work running.
      "--expose-internals",
      "--no-orphans",
      `--parallel=${concurrency}`,
      "--randomize",
      `--seed=${seed}`,
      "--timeout=60000",
      `--preload=${join(import.meta.dirname, "bun-test-preload.mjs")}`,
      ...(rejectSkips
        ? [`--preload=${join(import.meta.dirname, "release-test-skips.mjs")}`]
        : []),
      ...(env.LUX_FEEDBACK_COVERAGE === "1"
        ? [
            "--coverage",
            "--coverage-reporter=lcov",
            "--coverage-dir=test-results/coverage",
          ]
        : []),
      "--reporter=junit",
      `--reporter-outfile=${report}`,
      ...files.map((file) => `./${file}`),
    ],
    {
      env: {
        ...env,
        LUX_FEEDBACK_COVERAGE: undefined,
        LUX_TEST_NODE: process.execPath,
      },
      signal,
      // A test that starts a browser makes Bun ignore gentler signals.
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let file = null;
  const failed = new Set();
  // A failure is recorded as it happens, so it survives a later job timeout.
  const read = async (stream, output) => {
    for await (const line of createInterface({ input: stream })) {
      output.write(`${line}\n`);
      file =
        /^(?:::group::)?(test\/[\w-]+\.test\.ts):$/.exec(line)?.[1] ?? file;
      // The closing summary repeats every failure without its file.
      if (/^\d+ tests? failed:$/.test(line)) file = null;
      const name = /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/.exec(line)?.[1];
      // Cancelling the suite also stops tests midway. Those did not fail.
      if (name && !signal.aborted && (file || files.includes(name))) {
        failed.add(file ?? name);
        onFailure({ file: file ?? name, name });
      }
    }
  };
  const [code] = await Promise.all([
    new Promise((done, fail) => {
      /** @type {Error | undefined} */
      let failure;
      // A cancelled run reports its error before Bun has stopped. Wait for that,
      // so nothing still uses the databases when they are removed.
      child.once("error", (/** @type {Error} */ error) => {
        failure = error;
        if (!child.pid) fail(error);
      });
      child.once("close", (status) =>
        failure ? fail(failure) : done(status ?? 1),
      );
    }),
    read(child.stdout, process.stdout),
    read(child.stderr, process.stderr),
  ]);
  // Bun names no test for an error thrown after a file's tests have ended.
  for (const { file: late, passed, skipped } of suitesIn(report, rejectSkips))
    if (!passed && !failed.has(late)) {
      failed.add(late);
      const name =
        rejectSkips && skipped
          ? `Skipped release tests: ${skipped}`
          : "error outside a test";
      console.error(late, name);
      onFailure({ file: late, name });
    }
  if (code && !failed.size)
    onFailure({ file: null, name: `bun test stopped with code ${code}` });
  return code || (failed.size ? 1 : 0);
}

function suitesIn(report, rejectSkips) {
  if (!existsSync(report)) return [];
  return [
    ...readFileSync(report, "utf8").matchAll(
      /<testsuite name="(test\/[\w-]+\.test\.ts)"[^>]*? tests="(\d+)"[^>]*? failures="(\d+)"[^>]*? skipped="(\d+)"[^>]*? time="([\d.]+)"/g,
    ),
  ].map(([, file, tests, failures, skips, seconds]) => ({
    file,
    skipped: Number(skips),
    elapsedMs: Number(seconds) * 1000,
    // Bun reports a file it cannot parse as one with no tests and no failures.
    // Every unit file has tests, so a file that ran none is broken.
    passed:
      failures === "0" && tests !== "0" && (!rejectSkips || skips === "0"),
  }));
}

// How long each file took, and proof that every file ran.
export function bunTestDurations(report, files, rejectSkips = false) {
  const suites = suitesIn(report, rejectSkips);
  const ran = new Set(suites.map(({ file }) => file));
  const missing = files.filter((file) => !ran.has(file));
  if (missing.length || ran.size !== suites.length)
    throw new Error(`These test files did not run once: ${missing.join(", ")}`);
  return suites;
}
