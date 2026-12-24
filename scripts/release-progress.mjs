import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { repository } from "../src/repository.ts";
const phase = process.argv[2];
const phases = ["selected", "preparing", "promoting", "accepting"];
assert(phases.includes(phase));
assert.equal(process.env.GITHUB_REPOSITORY, repository);
const selection = JSON.parse(await readFile("release-selection.json", "utf8"));
assert.equal(selection.owner, process.env.GITHUB_RUN_ID);
assert.equal(selection.sha, process.env.RELEASE_SHA);
const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
assert(Number.isSafeInteger(attempt) && attempt > 0);
let previous;
try {
  previous = JSON.parse(await readFile("release-outcome.json", "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (previous) {
  assert.equal(previous.attempt, attempt);
  assert(
    phases.indexOf(phase) >= phases.indexOf(previous.phase),
    "Release checkpoints cannot move backwards.",
  );
}
await writeFile(
  "release-outcome.json",
  JSON.stringify(
    {
      owner: selection.owner,
      sha: selection.sha,
      mainSha: selection.mainSha,
      tree: selection.tree,
      attempt,
      phase,
      at: new Date().toISOString(),
    },
    null,
    2,
  ) + "\n",
);
