import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { parseEnv } from "node:util";
import { GithubQueue } from "./queue-github.mjs";
import { queuedReleaseGate } from "./release-guard.mjs";
import { validateReleaseIdentity } from "./queue-reconcile.mjs";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.GITHUB_REPOSITORY, "gholtzap/lux");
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
const env = parseEnv(await readFile(".vercel/.env.production.local", "utf8"));
assert.equal(env.APP_ORIGIN, "https://luxagent.dev");
assert.match(env.DISCORD_APPLICATION_ID || "", /^\d{15,22}$/);
assert(env.DISCORD_BOT_TOKEN, "Discord application credentials are required.");
// Discord verifies a signed ping before accepting this endpoint. Registering
// commands and removing the legacy guild copy are idempotent and bounded.
execFileSync(
  process.execPath,
  [
    "scripts/discord-setup.ts",
    ...(env.DISCORD_GUILD_ID ? [env.DISCORD_GUILD_ID] : []),
  ],
  {
    env: {
      ...process.env,
      APP_ORIGIN: env.APP_ORIGIN,
      DISCORD_APPLICATION_ID: env.DISCORD_APPLICATION_ID,
      DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN,
    },
    stdio: "inherit",
    timeout: 60000,
  },
);
await current();
Object.assign(receipt.discord, {
  configured: true,
  applicationId: env.DISCORD_APPLICATION_ID,
});
await writeFile(
  "release-receipt.json",
  JSON.stringify(receipt, null, 2) + "\n",
);
