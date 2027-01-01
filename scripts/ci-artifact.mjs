import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { get, list } from "./ci-store.mjs";
import { repository } from "../src/repository.ts";

// waiting + no output + running producer -> waiting
// waiting + unique output + healthy producer -> available -> caller verifies receipt
// any + failed/cancelled producer, duplicate/foreign output, or missing completed
// output -> failed; the caller's bounded deadline also stops an abandoned wait.
// When either job runs on GitHub, another step copies the build to the
// consumer's store. Missing completed output then means the copy is pending.
// waiting + unreadable producer -> waiting; output is never used until GitHub
// confirms its producer, and the same deadline bounds the repeated reads.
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
    (item) =>
      item.name === expected.name &&
      item.attempt === expected.attempt &&
      !item.expired,
  );
  assert(matches.length <= 1, "Duplicate build artifacts.");
  if (matches.length) {
    assert.equal(
      matches[0].runId,
      expected.runId,
      "The artifact belongs to another run.",
    );
    return "available";
  }
  assert(
    producer.status !== "completed" || expected.copied,
    "The completed producer has no artifact.",
  );
  return "waiting";
}
export async function waitForArtifact() {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.GITHUB_REPOSITORY, repository);
  assert.match(process.env.CANDIDATE || "", /^[a-f0-9]{40}$/);
  const runId = Number(process.env.GITHUB_RUN_ID),
    attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
  assert(
    Number.isSafeInteger(runId) &&
      runId > 0 &&
      Number.isSafeInteger(attempt) &&
      attempt > 0,
  );
  const name = `queue-app-${process.env.CANDIDATE}`;
  const producerName = "prepare";
  const api = (path) =>
    JSON.parse(
      execFileSync(
        "gh",
        ["api", `repos/${repository}/actions/runs/${runId}/${path}`],
        { encoding: "utf8", timeout: 15000 },
      ),
    );
  // The build may run for five minutes. A failed build ends the wait early.
  const started = Date.now(),
    deadline = started + 300000,
    copied =
      process.env.RUNNER_ENVIRONMENT === "github-hosted" ||
      process.env.LUX_CI_COPY_APP === "true";
  let producer,
    readError,
    lastJobsAt = 0;
  while (Date.now() < deadline) {
    const artifacts = await list(runId);
    const present = artifacts.some(
      (item) => item.name === name && item.attempt === attempt && !item.expired,
    );
    if (!producer || present || Date.now() - lastJobsAt >= 15000) {
      let jobs;
      try {
        jobs = api(`attempts/${attempt}/jobs?per_page=100`);
        readError = undefined;
      } catch (error) {
        readError = error;
        console.log(
          `::warning::Could not read the build status from GitHub. Trying again: ${error.message}`,
        );
        await setTimeout(2000);
        continue;
      }
      assert(jobs.total_count <= 100, "Producer discovery was truncated.");
      producer = jobs.jobs.find((job) => job.name === producerName);
      lastJobsAt = Date.now();
    }
    if (
      artifactState(artifacts, producer, { name, runId, attempt, copied }) ===
      "available"
    ) {
      await get(runId, name, ".", {
        expected: ["next-build.tgz", "next-build.json"],
      });
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/ci-artifact-app.json",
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
    "The checked app artifact was not produced before its deadline.",
    { cause: readError },
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await waitForArtifact();
