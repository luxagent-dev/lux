import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { configureDiscordDeployment } from "./release-migrate.mjs";
import { GithubQueue } from "./queue-github.mjs";
import { queuedReleaseGate } from "./release-guard.mjs";
import { validateReleaseIdentity } from "./queue-reconcile.mjs";
import { repository } from "../src/repository.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.GITHUB_REPOSITORY, repository);
assert.equal(process.env.GITHUB_EVENT_NAME, "workflow_dispatch");
assert.equal(process.env.GITHUB_REF, "refs/heads/main");
assert.equal(process.env.QUEUE_RELEASE, "true");
const receipt = JSON.parse(await readFile("release-receipt.json", "utf8"));
const current = () =>
  queuedReleaseGate(new GithubQueue({ readToken: process.env.GH_TOKEN }), {
    sha: process.env.RELEASE_SHA,
    mainSha: process.env.RELEASE_MAIN_SHA,
    owner: process.env.GITHUB_RUN_ID,
  });
validateReleaseIdentity(await current(), receipt);
assert.equal(receipt.promoted, true);
assert.equal(receipt.canonicalVerified, true);
assert.equal(receipt.canonicalURL, "https://luxagent.dev");
assert.equal(receipt.discord.transport, "http");
assert.equal(receipt.discord.commit, receipt.sha);
assert.equal(receipt.discord.deploymentId, receipt.deploymentId);
assert.equal(receipt.discord.deploymentId, receipt.canonicalDeploymentId);
assert.equal(receipt.discord.unsignedRejected, true);
const configured = await configureDiscordDeployment(receipt.url, receipt.sha);
await current();
Object.assign(receipt.discord, {
  configured: true,
  applicationId: configured.applicationId,
});
await writeFile(
  "release-receipt.json",
  JSON.stringify(receipt, null, 2) + "\n",
);
