import { createSharedArchive } from "./ci-shared-app.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile, rm } from "node:fs/promises";
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { restoreWorkerCache } from "./ci-worker-cache.mjs";

async function hash(path) {
  const value = createHash("sha256");
  for await (const chunk of createReadStream(path)) value.update(chunk);
  return value.digest("hex");
}
export function productionBuildIdentity() {
  const git = (ref) =>
    execFileSync("git", ["rev-parse", ref], {
      encoding: "utf8",
      timeout: 10000,
    }).trim();
  return {
    sha: git("HEAD"),
    tree: git("HEAD^{tree}"),
    runId: process.env.GITHUB_RUN_ID || "local",
    runAttempt: process.env.GITHUB_RUN_ATTEMPT || "1",
    nodeMajor: Number(process.versions.node.split(".")[0]),
  };
}
export async function validateProductionBuild(receipt, expected, archive) {
  for (const key of ["sha", "tree", "runId", "runAttempt", "nodeMajor"])
    assert.equal(
      receipt[key],
      expected[key],
      `Production build ${key} mismatch.`,
    );
  assert.equal(receipt.passed, true, "Production build did not pass.");
  assert(
    typeof receipt.buildId === "string" && receipt.buildId.trim().length > 0,
    "Production build is incomplete.",
  );
  assert.equal(
    receipt.archiveSha256,
    await hash(archive),
    "Production build archive changed.",
  );
}
export async function reuseProductionBuild() {
  const receipt = JSON.parse(await readFile("next-build.json", "utf8"));
  await validateProductionBuild(
    receipt,
    productionBuildIdentity(),
    "next-build.tgz",
  );
  assert.equal(
    (await readFile(".next/BUILD_ID", "utf8")).trim(),
    receipt.buildId,
    "Restored production build is incomplete.",
  );
  return receipt;
}
export async function saveProductionBuild({
  clerkPublishableKey,
  browserAssets = false,
  settings = {},
} = {}) {
  const buildId = (await readFile(".next/BUILD_ID", "utf8")).trim();
  assert(buildId, "Production build is incomplete.");
  if (browserAssets) {
    assert(
      (await readFile("dist/web/app.js")).length,
      "Browser bundle is missing.",
    );
    JSON.parse(
      await readFile("public/design-thumbnails/manifest.json", "utf8"),
    );
  }
  await createSharedArchive(
    "next-build.tgz",
    [".next", "dist", ...(browserAssets ? ["public/design-thumbnails"] : [])],
    { settings },
  );
  await writeFile(
    "next-build.json",
    JSON.stringify(
      {
        ...productionBuildIdentity(),
        passed: true,
        buildId,
        ...(browserAssets ? { browserAssets: true } : {}),
        publicConfiguration: { clerkPublishableKey },
        archiveSha256: await hash("next-build.tgz"),
      },
      null,
      2,
    ) + "\n",
  );
}

export async function restoreBrowserBuild() {
  const receipt = JSON.parse(await readFile("next-build.json", "utf8"));
  await validateProductionBuild(
    receipt,
    productionBuildIdentity(),
    "next-build.tgz",
  );
  assert.equal(
    receipt.browserAssets,
    true,
    "The checked build has no browser assets.",
  );
  // Browser cases start their own servers. With the checked build they serve it
  // at once instead of compiling the app in development mode.
  for (const path of [".next", "dist", "public/design-thumbnails"])
    await rm(path, { recursive: true, force: true, maxRetries: 5 });
  execFileSync("tar", ["-xzf", "next-build.tgz"], { stdio: "inherit" });
  assert(
    (await readFile("dist/web/app.js")).length,
    "Restored browser bundle is missing.",
  );
  JSON.parse(await readFile("public/design-thumbnails/manifest.json", "utf8"));
  return receipt;
}
async function main() {
  const operation = process.argv[2];
  assert(["create", "restore", "restore-browser"].includes(operation));
  if (operation === "restore-browser") {
    await restoreBrowserBuild();
  } else if (operation === "create") {
    const result = spawnSync("bun", ["run", "build"], { stdio: "inherit" });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, "Production build failed.");
    await saveProductionBuild();
  } else {
    const receipt = JSON.parse(await readFile("next-build.json", "utf8"));
    await validateProductionBuild(
      receipt,
      productionBuildIdentity(),
      "next-build.tgz",
    );
    await rm(".next", {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
    execFileSync("tar", ["-xzf", "next-build.tgz"], { stdio: "inherit" });
    await reuseProductionBuild();
    if (process.env.LUX_CI_IMAGE_REGISTRY !== "true")
      await restoreWorkerCache();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
