import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { GithubQueue } from "./queue-github.mjs";
import { repository } from "../src/repository.ts";

assert.equal(process.env.GITHUB_REPOSITORY, repository);
assert.equal(process.env.GITHUB_REF, "refs/heads/main");
const cloud = new GithubQueue({ readToken: process.env.GH_TOKEN });
let entry;
for (let attempt = 0; attempt < 15; attempt++) {
  entry = (await cloud.load()).entries.find(
    (e) => e.mainSha === process.env.GITHUB_SHA,
  );
  if (entry) break;
  await setTimeout(2000);
}
assert(entry, "Main has no completed queue integration record.");
assert.equal(await cloud.tree(entry.mainSha), entry.candidate.tree);
const checked = await cloud.integration(entry);
assert.equal(checked.conclusion, "success");
assert.equal(checked.sha, entry.candidate.sha);
assert.equal(checked.tree, entry.candidate.tree);
await writeFile(
  "queue-main-receipt.json",
  JSON.stringify(
    {
      mainSha: entry.mainSha,
      sourceSha: checked.sha,
      tree: checked.tree,
      integrationRunId: checked.runId,
      workerArchiveSha256: checked.archiveSha256,
    },
    null,
    2,
  ) + "\n",
);
console.log(
  "Main matches the exact source tree and build already checked by the queue.",
);
