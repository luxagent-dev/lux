import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GithubQueue, repository } from "./queue-github.mjs";

const cloud = new GithubQueue({ readToken: process.env.GH_TOKEN });
const artifacts = await cloud.api(
  `/actions/runs/${process.env.GITHUB_RUN_ID}/artifacts?per_page=100`,
);
const current = `queue-production-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
const prior = artifacts.artifacts
  .filter(
    (a) =>
      a.name.startsWith(`queue-production-${process.env.GITHUB_RUN_ID}-`) &&
      a.name !== current &&
      !a.expired,
  )
  .sort((a, b) => b.id - a.id)[0];
let recovered = false;
if (prior) {
  const directory = await mkdtemp(join(tmpdir(), "lux-release-recovery-"));
  try {
    execFileSync(
      "gh",
      [
        "run",
        "download",
        process.env.GITHUB_RUN_ID,
        "-R",
        repository,
        "--name",
        prior.name,
        "--dir",
        directory,
      ],
      { stdio: ["ignore", "pipe", "pipe"], timeout: 60000 },
    );
    let receipt;
    try {
      receipt = JSON.parse(
        await readFile(join(directory, "release-receipt.json"), "utf8"),
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (receipt) {
      assert.equal(receipt.sha, process.env.RELEASE_SHA);
      assert.equal(receipt.mainSha, process.env.RELEASE_MAIN_SHA);
      assert.equal(receipt.queueOwner, process.env.GITHUB_RUN_ID);
      assert.equal(
        receipt.checkRunId,
        Number(process.env.QUEUE_INTEGRATION_RUN_ID),
      );
      assert(/^https:\/\/lux-[a-z0-9-]+\.vercel\.app$/.test(receipt.url));
      assert(
        /^registry\.fly\.io\/lux-[a-z0-9-]+@sha256:[a-f0-9]{64}$/.test(
          receipt.image,
        ),
      );
      await writeFile(
        "release-receipt.json",
        JSON.stringify(receipt, null, 2) + "\n",
      );
      try {
        const acceptance = JSON.parse(
          await readFile(join(directory, "release-acceptance.json"), "utf8"),
        );
        assert.equal(acceptance.sha, receipt.sha);
        await writeFile(
          "release-acceptance.json",
          JSON.stringify(acceptance, null, 2) + "\n",
        );
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      recovered = true;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
if (process.env.GITHUB_OUTPUT)
  await appendFile(process.env.GITHUB_OUTPUT, `recovered=${recovered}\n`);
console.log(
  recovered
    ? "Restored this release owner and its original acceptance run."
    : "No earlier prepared deployment exists for this release owner.",
);
