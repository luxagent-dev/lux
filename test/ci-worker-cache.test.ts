// Failures: worker inputs change but reuse continues; CI-only changes invalidate
// reusable inputs; a foreign source, failed validation or changed archive is accepted.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  workerInputs,
  validateWorkerCache,
} from "../scripts/ci-worker-cache.mjs";

test("worker reuse follows all image inputs and rejects invalid receipts", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-worker-cache-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet");
    await mkdir(join(root, "src"));
    for (const path of [
      "Dockerfile.worker",
      "package.json",
      "bun.lock",
      "src/worker.ts",
      ".containerignore",
    ])
      await writeFile(join(root, path), path);
    const commit = () => {
      git("add", ".");
      git(
        "-c",
        "user.name=CI",
        "-c",
        "user.email=ci@example.test",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "--quiet",
        "-m",
        "Fixture",
      );
      return git("rev-parse", "HEAD");
    };
    const first = commit();
    const inputs = workerInputs(first, root);
    await mkdir(join(root, "scripts"));
    await writeFile(join(root, "scripts/check.mjs"), "changed CI");
    const ciOnly = commit();
    assert.equal(workerInputs(ciOnly, root), inputs);
    for (const path of [
      "Dockerfile.worker",
      "package.json",
      "bun.lock",
      "src/worker.ts",
      ".containerignore",
    ]) {
      await writeFile(join(root, path), "changed " + path);
      assert.notEqual(workerInputs(commit(), root), inputs, path);
    }
    const archive = join(root, "worker.oci");
    await writeFile(archive, "immutable image");
    const receipt = {
      sha: first,
      tree: "a".repeat(40),
      workerId: "sha256:" + "b".repeat(64),
      archiveSha256: createHash("sha256")
        .update("immutable image")
        .digest("hex"),
      runId: 123,
      runAttempt: 1,
    };
    const verification = {
      sourceSha: first,
      stages: [
        {
          args: ["test/local-infrastructure.ts"],
          state: "passed",
          exitCode: 0,
        },
      ],
    };
    const budget = { sourceSha: first, correctnessPassed: true };
    const expected = { runId: 123, runAttempt: 1 };
    await validateWorkerCache(
      { receipt, verification, budget },
      expected,
      archive,
    );
    for (const invalid of [
      { receipt: { ...receipt, runId: 124 }, verification, budget },
      { receipt, verification: { ...verification, sourceSha: ciOnly }, budget },
      {
        receipt,
        verification,
        budget: { ...budget, correctnessPassed: false },
      },
      {
        receipt,
        verification: {
          ...verification,
          stages: [
            {
              args: ["test/local-infrastructure.ts"],
              state: "failed",
              exitCode: 1,
            },
          ],
        },
        budget,
      },
    ])
      await assert.rejects(validateWorkerCache(invalid, expected, archive));
    await writeFile(archive, "changed image");
    await assert.rejects(
      validateWorkerCache({ receipt, verification, budget }, expected, archive),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
