import { restoreDiscordImage } from "./ci-images.mjs";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";

const selection = JSON.parse(await readFile("release-selection.json", "utf8"));
if (selection.devSha) {
  assert.equal(selection.owner, process.env.GITHUB_RUN_ID);
  assert.equal(selection.sha, process.env.RELEASE_SHA);
  if (process.argv[2] === "prepare") {
    await restoreDiscordImage(selection.integrationRunId);
    execFileSync(process.execPath, ["scripts/discord-release.mjs", "prepare"], {
      stdio: "inherit",
      timeout: 9 * 60 * 1000,
    });
    process.exit(0);
  }
  const receipt = JSON.parse(await readFile("release-receipt.json", "utf8"));
  assert.equal(receipt.sha, selection.sha);
  assert.equal(receipt.queueOwner, selection.owner);
  assert.equal(receipt.canonicalVerified, true);
  if (receipt.discordPrepared)
    await writeFile(
      "discord-image.json",
      JSON.stringify(receipt.discordPrepared, null, 2) + "\n",
    );
  execFileSync(
    process.execPath,
    [
      "scripts/discord-release.mjs",
      ...(receipt.discordPrepared ? ["--prepared-image"] : []),
    ],
    {
      stdio: "inherit",
      timeout: 9 * 60 * 1000,
    },
  );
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
