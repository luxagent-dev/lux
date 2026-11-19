import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repository } from "./queue-github.mjs";

export function validateReleaseReceipts(release, receipt, acceptance) {
  for (const key of ["sha", "mainSha", "tree"])
    assert.equal(receipt[key], release[key], `Release ${key} differs.`);
  assert.equal(receipt.queueOwner, release.owner);
  assert.equal(receipt.checkRunId, release.integrationRunId);
  assert.equal(receipt.promoted, true);
  assert.equal(receipt.canonicalVerified, true);
  assert.equal(acceptance.sha, release.sha);
  for (const key of [
    "passed",
    "cleanupComplete",
    "recordsRemoved",
    "chargeStable",
  ])
    assert.equal(acceptance[key], true, `Acceptance ${key} is not confirmed.`);
}

export async function reconcileRelease(cloud, queue, state) {
  const release = state.release;
  assert(release, "No release needs reconciliation.");
  const run = await cloud.api(`/actions/runs/${release.owner}`);
  assert.equal(run.status, "completed", "Wait for the release to finish.");
  const artifacts = await cloud.api(
    `/actions/runs/${release.owner}/artifacts?per_page=100`,
  );
  const candidates = artifacts.artifacts
    .filter(
      (a) =>
        !a.expired &&
        new RegExp(`^queue-production-${release.owner}-[0-9]+$`).test(a.name),
    )
    .sort((a, b) => b.id - a.id);
  assert(candidates.length, "No saved production receipt remains.");
  const directory = await mkdtemp(join(tmpdir(), "lux-reconcile-"));
  try {
    // A failed newer retry may contain incomplete receipts. Recover only an
    // earlier attempt with complete, matching success evidence; never rerun it.
    for (const artifact of candidates) {
      const destination = join(directory, String(artifact.id));
      execFileSync(
        "gh",
        [
          "run",
          "download",
          release.owner,
          "-R",
          repository,
          "--name",
          artifact.name,
          "--dir",
          destination,
        ],
        {
          env: { ...process.env, GH_TOKEN: await cloud.token() },
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 60000,
        },
      );
      let receipt, acceptance;
      try {
        receipt = JSON.parse(
          await readFile(join(destination, "release-receipt.json"), "utf8"),
        );
        acceptance = JSON.parse(
          await readFile(join(destination, "release-acceptance.json"), "utf8"),
        );
        validateReleaseReceipts(release, receipt, acceptance);
      } catch {
        continue;
      }
      await queue.finishRelease(release.owner, true, true, receipt);
      return;
    }
    throw Error(
      "No saved attempt proves successful deployment, acceptance, billing, and cleanup.",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
