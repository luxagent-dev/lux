import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

// waiting + no output + running producer -> waiting
// waiting + unique output + healthy producer -> available -> caller verifies receipt
// any + failed/cancelled producer, duplicate/foreign output, or missing completed
// output -> failed; the caller's bounded deadline also stops an abandoned wait.
export function artifactState(artifacts, producer, expected) {
  assert(
    producer,
    "The artifact producer is missing from this workflow attempt.",
  );
  if (producer.status === "completed")
    assert.equal(
      producer.conclusion,
      "success",
      "The artifact producer failed.",
    );
  const matches = artifacts.filter(
    (item) => item.name === expected.name && !item.expired,
  );
  assert(matches.length <= 1, "Duplicate build artifacts.");
  if (matches.length) {
    assert.equal(
      matches[0].workflow_run.id,
      expected.runId,
      "The artifact belongs to another run.",
    );
    return "available";
  }
  assert(
    producer.status !== "completed",
    "The completed producer has no artifact.",
  );
  return "waiting";
}
export async function waitForArtifact(kind) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.GITHUB_REPOSITORY, "gholtzap/lux");
  assert.match(process.env.CANDIDATE || "", /^[a-f0-9]{40}$/);
  const runId = Number(process.env.GITHUB_RUN_ID),
    attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
  assert(
    Number.isSafeInteger(runId) &&
      runId > 0 &&
      Number.isSafeInteger(attempt) &&
      attempt > 0,
  );
  assert(["app", "worker"].includes(kind));
  const name = `queue-${kind === "app" ? "app" : "image-worker"}-${process.env.CANDIDATE}`;
  const producerName = kind === "app" ? "prepare" : "images (worker)";
  const api = (path) =>
    JSON.parse(
      execFileSync(
        "gh",
        ["api", `repos/gholtzap/lux/actions/runs/${runId}/${path}`],
        { encoding: "utf8", timeout: 15000 },
      ),
    );
  const started = Date.now(),
    deadline = started + 180000;
  let producer,
    lastJobsAt = 0;
  while (Date.now() < deadline) {
    const artifacts = api("artifacts?per_page=100");
    assert(artifacts.total_count <= 100, "Artifact discovery was truncated.");
    const present = artifacts.artifacts.some(
      (item) => item.name === name && !item.expired,
    );
    if (!producer || present || Date.now() - lastJobsAt >= 15000) {
      const jobs = api(`attempts/${attempt}/jobs?per_page=100`);
      assert(jobs.total_count <= 100, "Producer discovery was truncated.");
      producer = jobs.jobs.find((job) => job.name === producerName);
      lastJobsAt = Date.now();
    }
    if (
      artifactState(artifacts.artifacts, producer, { name, runId }) ===
      "available"
    ) {
      execFileSync(
        "gh",
        [
          "run",
          "download",
          String(runId),
          "-R",
          "gholtzap/lux",
          "--name",
          name,
        ],
        { stdio: "inherit", timeout: 60000 },
      );
      await mkdir("test-results", { recursive: true });
      await writeFile(
        `test-results/ci-artifact-${kind}.json`,
        JSON.stringify({
          name,
          runId,
          attempt,
          producer: producerName,
          state: "available",
          waitedMs: Date.now() - started,
        }) + "\n",
      );
      return;
    }
    await setTimeout(2000);
  }
  throw Error(
    `The checked ${kind} artifact was not produced before its deadline.`,
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await waitForArtifact(process.argv[2]);
