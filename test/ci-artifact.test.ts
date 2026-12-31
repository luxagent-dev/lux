// Failures: consumers wait behind completed builds, accept a failed producer,
// confuse a previous attempt's artifact, or wait forever after cancellation.
// One failed GitHub read ends the wait, or hides that the producer failed.
// A GitHub machine gives up on a finished build before its copy has arrived.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { artifactState } from "../scripts/ci-artifact.mjs";
test("artifact readiness requires this run's unique output and a healthy producer", () => {
  const expected = {
    name: "queue-app-" + "a".repeat(40),
    runId: 42,
    attempt: 1,
  };
  const producer = { status: "in_progress", conclusion: null };
  const artifact = {
    id: 1,
    attempt: 1,
    name: expected.name,
    expired: false,
    runId: 42,
  };
  assert.equal(artifactState([], producer, expected), "waiting");
  assert.equal(artifactState([artifact], producer, expected), "available");
  assert.equal(
    artifactState(
      [artifact],
      { status: "completed", conclusion: "success" },
      expected,
    ),
    "available",
  );
  for (const conclusion of ["failure", "cancelled", "timed_out", "skipped"])
    assert.throws(() =>
      artifactState([artifact], { status: "completed", conclusion }, expected),
    );
  assert.throws(() =>
    artifactState([], { status: "completed", conclusion: "success" }, expected),
  );
  // A GitHub machine copies the output after its producer finishes.
  const copied = { ...expected, copied: true };
  assert.equal(
    artifactState([], { status: "completed", conclusion: "success" }, copied),
    "waiting",
  );
  assert.throws(() =>
    artifactState([], { status: "completed", conclusion: "failure" }, copied),
  );
  assert.equal(
    artifactState(
      [{ ...artifact, attempt: 1 }],
      { status: "completed", conclusion: "success" },
      { ...copied, attempt: 2 },
    ),
    "waiting",
  );
  assert.throws(() => artifactState([artifact, artifact], producer, expected));
  assert.throws(() =>
    artifactState([{ ...artifact, runId: 43 }], producer, expected),
  );
  assert.equal(
    artifactState([{ ...artifact, expired: true }], producer, expected),
    "waiting",
  );
});

// Runs the real command against a real store. Only the GitHub CLI is replaced:
// its first call fails, and later calls report the given producer.
async function waitAfterFailedRead(
  producer: object,
  { files = ["next-build.tgz", "next-build.json"], copying = false } = {},
) {
  const base = await mkdtemp(join(tmpdir(), "lux-ci-artifact-"));
  try {
    const candidate = "a".repeat(40),
      name = `queue-app-${candidate}`;
    const entry = join(base, "store/runs/42", name),
      bin = join(base, "bin"),
      work = join(base, "work");
    for (const path of [entry, bin, work])
      await mkdir(path, { recursive: true });
    await writeFile(join(entry, "next-build.tgz"), "built\n");
    await writeFile(join(entry, "next-build.json"), "{}\n");
    await writeFile(
      join(entry, ".lux-store.json"),
      JSON.stringify({
        version: 1,
        name,
        runId: 42,
        attempt: 1,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
        size: 9,
        files,
      }),
    );
    if (copying) await rename(entry, join(base, "pending"));
    await writeFile(
      join(base, "jobs.json"),
      JSON.stringify({
        total_count: 1,
        jobs: [{ name: "prepare", ...producer }],
      }),
    );
    await writeFile(
      join(bin, "gh"),
      `#!/bin/sh
echo call >> "${base}/calls"
[ "$(wc -l < "${base}/calls")" -eq 1 ] && { echo "HTTP 502" >&2; exit 1; }
if [ -d "${base}/pending" ]; then mv "${base}/pending" "${entry}"; fi
cat "${base}/jobs.json"
`,
      { mode: 0o755 },
    );
    const result = await promisify(execFile)(
      process.execPath,
      [join(process.cwd(), "scripts/ci-artifact.mjs"), "app"],
      {
        cwd: work,
        timeout: 30000,
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env.PATH}`,
          LUX_CI_STORE: join(base, "store"),
          GITHUB_ACTIONS: "true",
          RUNNER_ENVIRONMENT: "self-hosted",
          LUX_CI_COPY_APP: String(copying),
          GITHUB_REPOSITORY: "luxagent-dev/lux",
          GITHUB_RUN_ID: "42",
          GITHUB_RUN_ATTEMPT: "1",
          CANDIDATE: candidate,
        },
      },
    ).then(
      () => ({ ok: true, stderr: "" }),
      (error) => ({ ok: false, stderr: String(error.stderr) }),
    );
    return {
      ...result,
      calls:
        (await readFile(join(base, "calls"), "utf8")).split("\n").length - 1,
      receipt: await readFile(join(work, "next-build.json"), "utf8").catch(
        () => null,
      ),
      output: await readFile(join(work, "next-build.tgz"), "utf8").catch(
        () => null,
      ),
    };
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}
test("one failed GitHub read does not end the wait or hide a failed producer", async () => {
  const healthy = await waitAfterFailedRead({
    status: "in_progress",
    conclusion: null,
  });
  assert.equal(healthy.ok, true, healthy.stderr);
  assert.equal(healthy.output, "built\n");
  assert.equal(healthy.calls, 2);

  const failed = await waitAfterFailedRead({
    status: "completed",
    conclusion: "failure",
  });
  assert.equal(failed.ok, false);
  assert.match(failed.stderr, /The artifact producer failed/);
  assert.equal(failed.output, null);
  assert.equal(failed.calls, 2);
});

test("a completed app build must list its receipt before the archive is copied", async () => {
  const result = await waitAfterFailedRead(
    { status: "completed", conclusion: "success" },
    { files: ["next-build.tgz"] },
  );
  assert.equal(result.ok, false);
  assert.match(result.stderr, /Unexpected artifact files/);
  assert.equal(result.output, null);
  assert.equal(result.receipt, null);
});

test("a Mac mini service waits for a finished GitHub build to reach its store", async () => {
  const result = await waitAfterFailedRead(
    { status: "completed", conclusion: "success" },
    { copying: true },
  );
  assert.equal(result.ok, true, result.stderr);
  assert.equal(result.output, "built\n");
  assert.equal(result.receipt, "{}\n");
});
