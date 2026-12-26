import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { get, list, remove } from "./ci-store.mjs";
import {
  validateDeployableBuild,
  verifyDeployableOutput,
} from "./ci-vercel-build.mjs";
import { productionBuildIdentity } from "./ci-production-build.mjs";
const run = process.env.GITHUB_RUN_ID,
  name = `queue-deployable-${process.env.CANDIDATE}`;
console.log(
  "PROOF store has:",
  (await list(run))
    .map(
      (e) =>
        `${e.name.replace(/-[a-f0-9]{40}$/, "")} ${(e.size / 1e6).toFixed(1)}MB`,
    )
    .join(", "),
);
const directory = await mkdtemp("test-release-");
await get(run, name, directory);
const receipt = JSON.parse(
  await readFile(join(directory, "vercel-build.json"), "utf8"),
);
const archive = join(directory, "vercel-build.tgz");
assert.equal(
  createHash("sha256")
    .update(await readFile(archive))
    .digest("hex"),
  process.env.DIGEST,
);
await validateDeployableBuild(
  receipt,
  { ...productionBuildIdentity(), projectId: "prj_bench", orgId: "team_bench" },
  archive,
);
await rm(".vercel", { recursive: true, force: true });
execFileSync("tar", ["--same-permissions", "-xzf", archive]);
await verifyDeployableOutput(receipt);
console.log(
  "PROOF the release accepts this build, and its bytes match the build job's",
);
await rm(directory, { recursive: true });
await rm(".vercel", { recursive: true, force: true });
for (const e of await list(run)) await remove(run, e.name);
console.log(
  "PROOF removed this test's files from the store:",
  (await list(run)).length,
  "left",
);
