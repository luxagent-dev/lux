import assert from "node:assert/strict";
import { appendFile, writeFile } from "node:fs/promises";
import { GithubQueue } from "./queue-github.mjs";
import {
  releaseBundles,
  validateReleaseIdentity,
  validateReleaseReceipts,
} from "./queue-reconcile.mjs";
const cloud = new GithubQueue({ readToken: process.env.GH_TOKEN });
const release = (await cloud.load()).release;
assert.equal(
  release?.owner,
  process.env.GITHUB_RUN_ID,
  "This job does not own the release.",
);
assert.equal(release.sha, process.env.RELEASE_SHA);
assert.equal(release.mainSha, process.env.RELEASE_MAIN_SHA);
assert.equal(
  process.env.LUX_RELEASE_LIVE_ACCEPTANCE !== "false",
  release.liveAcceptance !== false,
  "The selected live acceptance mode changed.",
);
assert.equal(
  release.integrationRunId,
  Number(process.env.QUEUE_INTEGRATION_RUN_ID),
);
const bundles = await releaseBundles(cloud, release);
const valid = [];
for (const bundle of bundles) {
  try {
    validateReleaseIdentity(release, bundle.receipt);
    assert(/^https:\/\/lux-[a-z0-9-]+\.vercel\.app$/.test(bundle.receipt.url));
    assert(
      bundle.receipt.execution === "openai_hosted" ||
        /^registry\.fly\.io\/lux-[a-z0-9-]+@sha256:[a-f0-9]{64}$/.test(
          bundle.receipt.image,
        ),
    );
    if (bundle.acceptance) assert.equal(bundle.acceptance.sha, release.sha);
    valid.push(bundle);
  } catch {
    /* Invalid evidence is never restored. */
  }
}
assert(
  new Set(valid.map((b) => b.acceptance?.runId).filter(Boolean)).size <= 1,
  "Conflicting acceptance run identities.",
);
const complete = valid.find((b) => {
  try {
    validateReleaseReceipts(release, b.receipt, b.acceptance);
    return true;
  } catch {
    return false;
  }
});
const recovered =
  complete || valid.find((b) => b.acceptance?.runId) || valid[0];
if (!recovered && Number(process.env.GITHUB_RUN_ATTEMPT) > 1)
  throw Error(
    "No durable receipt remains for this retry. Reconcile the original release before starting more paid work.",
  );
if (
  recovered &&
  !complete &&
  release.liveAcceptance !== false &&
  !recovered.acceptance?.runId &&
  Number(process.env.GITHUB_RUN_ATTEMPT) > 1
)
  throw Error(
    "A retry needs the original acceptance identity or completed receipts; no paid run will be started.",
  );
if (recovered) {
  await writeFile(
    "release-receipt.json",
    JSON.stringify(recovered.receipt, null, 2) + "\n",
  );
  if (recovered.acceptance)
    await writeFile(
      "release-acceptance.json",
      JSON.stringify(recovered.acceptance, null, 2) + "\n",
    );
}
if (process.env.GITHUB_OUTPUT)
  await appendFile(
    process.env.GITHUB_OUTPUT,
    `recovered=${!!recovered}\ncompleted=${!!complete}\n`,
  );
console.log(
  complete
    ? "Recovered completed deployment and acceptance; no build or paid test is needed."
    : recovered
      ? "Restored the same deployment and acceptance identity."
      : "No earlier release exists; preparation may proceed.",
);
