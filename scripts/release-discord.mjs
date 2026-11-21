import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";

const selection = JSON.parse(await readFile("release-selection.json", "utf8"));
if (selection.devSha) {
  assert.equal(selection.owner, process.env.GITHUB_RUN_ID);
  assert.equal(selection.sha, process.env.RELEASE_SHA);
  const receipt = JSON.parse(await readFile("release-receipt.json", "utf8"));
  assert.equal(receipt.sha, selection.sha);
  assert.equal(receipt.queueOwner, selection.owner);
  assert.equal(receipt.canonicalVerified, true);
  execFileSync(process.execPath, ["scripts/discord-release.mjs"], {
    stdio: "inherit",
    timeout: 9 * 60 * 1000,
  });
  const discord = JSON.parse(
    await readFile("discord-release-receipt.json", "utf8"),
  );
  assert.equal(discord.commit, selection.sha);
  for (const key of ["sameMachine", "sameVolume", "cardVerified"])
    assert.equal(discord[key], true);
  receipt.devSha = selection.devSha;
  receipt.discord = Object.fromEntries(
    [
      "commit",
      "machineId",
      "image",
      "sourceSha256",
      "sameMachine",
      "sameVolume",
      "cardVerified",
    ].map((key) => [key, discord[key]]),
  );
  await writeFile(
    "release-receipt.json",
    JSON.stringify(receipt, null, 2) + "\n",
  );
}
