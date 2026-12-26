import { workerDependencyInputs } from "./ci-worker-cache.mjs";
import { assertBuildRef } from "./ci-build-ref.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { setTimeout } from "node:timers/promises";
import { productionBuildIdentity } from "./ci-production-build.mjs";
import { owner, ownerId, repository } from "../src/repository.ts";

export function validateImageReceipt(receipt, expected) {
  for (const key of [
    "sha",
    "tree",
    "runId",
    "runAttempt",
    "kind",
    "inputs",
    "platform",
  ])
    assert.equal(receipt[key], expected[key], `Image ${key} changed.`);
  assert.match(receipt.image, /@sha256:[a-f0-9]{64}$/);
  assert.equal(
    receipt.image.split("@")[0],
    expected.repository,
    "Image registry changed.",
  );
}
export async function imageInputs(kind) {
  assert.equal(kind, "worker");
  const inputs = workerDependencyInputs(productionBuildIdentity().sha);
  if (inputs) return inputs;
  const hash = createHash("sha256");
  for (const file of [
    `Dockerfile.${kind}`,
    "package.json",
    "bun.lock",
    ".dockerignore",
  ])
    hash
      .update(`${file}\0`)
      .update(await readFile(file))
      .update("\0");
  return hash.digest("hex");
}
function command(args, input) {
  const result = spawnSync("podman", args, {
    input,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    stdio: input ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
  });
  assert.equal(result.error, undefined);
  if (result.status !== 0)
    throw Error(
      `Podman ${args[0]} failed (${result.status}). ${input ? "Registry authentication failed." : result.stderr.slice(-3000)}`,
    );
  return result.stdout.trim();
}
async function pullImage(image, authfile) {
  const deadline = Date.now() + 60000;
  for (let attempt = 0; attempt < 2; attempt++) {
    const remaining = deadline - Date.now();
    assert(remaining > 0, "The registry read deadline expired.");
    const result = spawnSync(
      "podman",
      ["pull", "--authfile", authfile, image],
      {
        encoding: "utf8",
        timeout: remaining,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    if (result.error) return result;
    const transient = result.stderr?.match(
      /HTTP status:\s*(429|500|502|503|504)\b/i,
    );
    if (result.status === 0 || !transient || attempt === 1) return result;
    // Only the idempotent registry read repeats. Neither an image build nor a
    // test is retried, and authentication/integrity errors remain immediate.
    console.warn(
      `Registry read returned HTTP ${transient[1]}; making its second and final transfer attempt.`,
    );
    await setTimeout(Math.min(1000, Math.max(0, deadline - Date.now())));
  }
  throw Error("The registry read did not finish.");
}
const workerPackage = "lux-ci-worker";

export function imageRepository(kind) {
  assert.equal(kind, "worker");
  return `ghcr.io/${owner}/${workerPackage}`;
}
export function dependencyCacheHit(result) {
  if (result === null) return false;
  // A pull killed at its deadline can still exit 0 without the image.
  if (result.status === 0 && !result.error) return true;
  const error =
    result.error?.message || result.stderr || "Unknown Podman error";
  assert(
    /manifest unknown|manifest.*not found|name unknown|404/i.test(error),
    `Worker dependency lookup failed; refusing an unverified cache fallback. ${error.slice(-1500)}`,
  );
  return false;
}
export async function prefetchWorkerDependencies() {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.GITHUB_REPOSITORY, repository);
  assertBuildRef();
  assert.equal(process.platform, "linux");
  const started = Date.now();
  const identity = productionBuildIdentity();
  assert.equal(identity.sha, process.env.CANDIDATE);
  if (process.env.LUX_CI_COLD_CACHE === "true")
    return { state: "cold", cacheOnly: true };
  const inputs = workerDependencyInputs(identity.sha);
  if (!inputs) return { state: "unsupported", cacheOnly: true };
  assert(process.env.GH_TOKEN, "The worker registry credential is required.");
  const directory = await mkdtemp(join(tmpdir(), "lux-ci-prefetch-"));
  const authfile = join(directory, "auth.json");
  try {
    const login = spawnSync(
      "podman",
      [
        "login",
        "--authfile",
        authfile,
        "--username",
        owner,
        "--password-stdin",
        "ghcr.io",
      ],
      { input: process.env.GH_TOKEN, encoding: "utf8", timeout: 15000 },
    );
    assert.equal(
      login.status,
      0,
      "Worker prefetch registry authentication failed.",
    );
    const result = await pullImage(
      `${imageRepository("worker")}:deps-${inputs}`,
      authfile,
    );
    return {
      state: dependencyCacheHit(result) ? "hit" : "miss",
      cacheOnly: true,
      inputs,
      elapsedMs: Date.now() - started,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
export function obsoleteWorkerImages(
  versions,
  protectedDigests,
  now = Date.now(),
) {
  const protected_ = new Set(
    protectedDigests.map((value) => value.split("@").at(-1)),
  );
  const counts = { source: 0, dependencies: 0 };
  return [...versions]
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .filter((version) => {
      const tags = version.metadata?.container?.tags || [];
      const source =
        tags.length && tags.every((tag) => /^sha-[a-f0-9]{40}$/.test(tag));
      const dependencies =
        tags.length && tags.every((tag) => /^deps-[a-f0-9]{64}$/.test(tag));
      if (!source && !dependencies) return false;
      const category = source ? "source" : "dependencies";
      const retained = counts[category]++ < (source ? 20 : 8);
      return (
        !retained &&
        !protected_.has(version.name) &&
        Date.parse(version.created_at) < now - 86400000
      );
    });
}
// Self-hosted runners keep their container storage between jobs, so every built
// or pulled worker image stays on the machine until something removes it.
// Local copies follow the registry's retention rule.
export function pruneLocalWorkerImages(protectedImages) {
  const imageName = imageRepository("worker");
  const podman = (args) =>
    execFileSync("podman", args, {
      encoding: "utf8",
      timeout: 60000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  try {
    const images = JSON.parse(
      podman(["images", "--filter", `reference=${imageName}`, "--format=json"]),
    );
    const versions = images.map((image) => ({
      id: image.Id,
      // Podman can record both a local and a registry digest for one image.
      name: (
        image.RepoDigests?.find((digest) => protectedImages.includes(digest)) ||
        image.Id
      )
        .split("@")
        .at(-1),
      created_at: new Date(image.Created * 1000).toISOString(),
      metadata: {
        container: {
          // Validation jobs pull by digest, which leaves no tag. Any other name,
          // such as a running job's own tag, stays unrecognized and is kept.
          tags: (image.Names || []).map((name) => {
            if (name.startsWith(`${imageName}:`))
              return name.slice(imageName.length + 1);
            const revision =
              image.Labels?.["org.opencontainers.image.revision"];
            return name.startsWith(`${imageName}@`) && revision
              ? `sha-${revision}`
              : name;
          }),
        },
      },
    }));
    const obsolete = obsoleteWorkerImages(versions, protectedImages);
    // Without --force, Podman refuses to remove an image that a container uses.
    // Other jobs share this storage and may remove the same image first.
    if (obsolete.length)
      podman(["rmi", "--ignore", ...obsolete.map((version) => version.id)]);
  } catch (error) {
    // The image is already checked. Disk cleanup must not decide its result.
    console.warn(
      `Old local worker images were not all removed. ${(error.stderr || error.message).slice(-1500)}`,
    );
  }
}
const workerPackagePath = `orgs/${owner}/packages/container/${workerPackage}`;

function packageApi(path, method = "GET") {
  const result = execFileSync("gh", ["api", `/${path}`, "--method", method], {
    encoding: "utf8",
    timeout: 15000,
  });
  return result.trim() ? JSON.parse(result) : null;
}

function assertPrivateWorkerPackage() {
  const metadata = packageApi(workerPackagePath);
  assert.equal(
    metadata?.visibility,
    "private",
    "CI images must remain private.",
  );
  assert.equal(metadata.name, workerPackage);
  assert.equal(metadata.owner.login, owner);
  assert.equal(String(metadata.owner.id), ownerId);
  // Scoped package responses may omit the linked private repository.
  if (metadata.repository)
    assert.equal(metadata.repository.full_name, repository);
}

function pushWorkerImage(tag, authfile, digestfile) {
  // Check after the build and immediately before each upload.
  assertPrivateWorkerPackage();
  command(["push", "--authfile", authfile, "--digestfile", digestfile, tag]);
}

async function retainWorkerImages(protectedDigests) {
  assertPrivateWorkerPackage();
  const versions = [];
  for (let page = 1; page <= 2; page++) {
    const next = packageApi(
      `${workerPackagePath}/versions?per_page=100&page=${page}`,
    );
    versions.push(...next);
    if (next.length < 100) break;
    assert(page < 2, "CI image history exceeded its cleanup bound.");
  }
  for (const version of obsoleteWorkerImages(versions, protectedDigests))
    packageApi(`${workerPackagePath}/versions/${version.id}`, "DELETE");
}
export async function buildImage(kind) {
  const identity = productionBuildIdentity();
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assertBuildRef();
  assert.equal(process.env.GITHUB_REPOSITORY, repository);
  assert.equal(identity.sha, process.env.CANDIDATE);
  execFileSync("git", ["diff", "--exit-code", "HEAD"]);
  const imageName = imageRepository(kind),
    inputs = await imageInputs(kind);
  const token = process.env.GH_TOKEN;
  assert(token, "The image registry credential is required.");
  const directory = await mkdtemp(join(tmpdir(), "lux-ci-image-"));
  const authfile = join(directory, "auth.json");
  // Native Linux storage is job-local on hosted runners. Never change a user's
  // configured engine, connection, credential store, or production machine.
  assert.equal(process.platform, "linux");
  try {
    command(
      [
        "login",
        "--authfile",
        authfile,
        "--username",
        owner,
        "--password-stdin",
        imageName.split("/")[0],
      ],
      token,
    );
    const tag = `${imageName}:sha-${identity.sha}`;
    const args = [
      "build",
      "--layers",
      "--skip-unused-stages=true",
      "--authfile",
      authfile,
      "--platform",
      "linux/amd64",
      "--label",
      `org.opencontainers.image.revision=${identity.sha}`,
      "--label",
      `org.opencontainers.image.source=https://github.com/${repository}`,
      "-f",
      `Dockerfile.${kind}`,
      "-t",
      tag,
    ];
    let cacheHit = false;
    let dependencyImage;
    if (kind === "worker") {
      const dependencyTag = `${imageName}:deps-${inputs}`;
      const result =
        process.env.LUX_CI_COLD_CACHE === "true"
          ? null
          : await pullImage(dependencyTag, authfile);
      cacheHit = dependencyCacheHit(result);
      if (!cacheHit) {
        command([
          "build",
          "--authfile",
          authfile,
          "--platform",
          "linux/amd64",
          "--target",
          "dependencies",
          "--label",
          `org.opencontainers.image.source=https://github.com/${repository}`,
          "-f",
          "Dockerfile.worker",
          "-t",
          dependencyTag,
          ".",
        ]);
        pushWorkerImage(
          dependencyTag,
          authfile,
          join(directory, "dependency-digest"),
        );
        const pulled = await pullImage(dependencyTag, authfile);
        assert(
          pulled.status === 0 && !pulled.error,
          `The published dependency image could not be read. ${pulled.error?.message || pulled.stderr?.slice(-1500)}`,
        );
      }
      // Pin the dependency manifest itself. A mutable cache tag is never the
      // worker artifact, and each candidate copies its complete fresh source.
      // RepoDigests supplies the registry's canonical manifest digest.
      const [dependency] = JSON.parse(
        command(["image", "inspect", dependencyTag]),
      );
      const base = dependency.RepoDigests.find((value) =>
        value.startsWith(imageName + "@sha256:"),
      );
      assert(base, "Worker dependency digest is missing.");
      dependencyImage = base;
      args.push("--build-arg", `WORKER_BASE=${base}`);
    }
    command([...args, "."]);
    pushWorkerImage(tag, authfile, join(directory, "digest"));
    const digest = (await readFile(join(directory, "digest"), "utf8")).trim();
    assert.match(digest, /^sha256:[a-f0-9]{64}$/);
    const receipt = {
      ...identity,
      kind,
      inputs,
      platform: "linux/amd64",
      image: `${imageName}@${digest}`,
      cacheHit,
    };
    validateImageReceipt(receipt, {
      ...identity,
      kind,
      inputs,
      platform: "linux/amd64",
      repository: imageName,
    });
    await mkdir("test-results", { recursive: true });
    await writeFile(
      `${kind}-image.json`,
      JSON.stringify(receipt, null, 2) + "\n",
    );
    if (kind === "worker") {
      await retainWorkerImages([receipt.image, dependencyImage]);
      pruneLocalWorkerImages([receipt.image, dependencyImage]);
    }
    console.log(
      `Prepared ${kind} image ${receipt.image}; dependencies ${cacheHit ? "reused" : "built"}.`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
export async function loadWorkerImage() {
  const receipt = JSON.parse(await readFile("worker-image.json", "utf8"));
  validateImageReceipt(receipt, {
    ...productionBuildIdentity(),
    kind: "worker",
    inputs: await imageInputs("worker"),
    platform: "linux/amd64",
    repository: imageRepository("worker"),
  });
  assert(process.env.GH_TOKEN);
  const directory = await mkdtemp(join(tmpdir(), "lux-ci-image-"));
  try {
    const authfile = join(directory, "auth.json");
    command(
      [
        "login",
        "--authfile",
        authfile,
        "--username",
        owner,
        "--password-stdin",
        "ghcr.io",
      ],
      process.env.GH_TOKEN,
    );
    const pulled = await pullImage(receipt.image, authfile);
    assert(
      pulled.status === 0 && !pulled.error,
      `The checked worker image could not be read. ${pulled.error?.message || pulled.stderr?.slice(-1500)}`,
    );
    const [image] = JSON.parse(command(["image", "inspect", receipt.image]));
    assert.equal(
      image.Config.Labels["org.opencontainers.image.revision"],
      receipt.sha,
    );
    assert.equal(`${image.Os}/${image.Architecture}`, receipt.platform);
    assert.equal(image.Config.User, "node");
    assert.equal(image.Config.WorkingDir, "/app");
    assert.deepEqual(image.Config.Cmd, ["node", "src/worker.ts"]);
    command([
      "tag",
      image.Id,
      process.env.LUX_WORKER_IMAGE_TAG || "lux-worker:test",
    ]);
    pruneLocalWorkerImages([receipt.image]);
    return image.Id;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv[2] === "build") await buildImage(process.argv[3]);
  else if (process.argv[2] === "load-worker") {
    const receipt = JSON.parse(await readFile("worker-image.json", "utf8"));
    assert.equal(receipt.sha, productionBuildIdentity().sha);
    const [image] = JSON.parse(
      command(["image", "inspect", "lux-worker:test"]),
    );
    assert.equal(
      image.Config.Labels["org.opencontainers.image.revision"],
      receipt.sha,
    );
    assert.equal(`${image.Os}/${image.Architecture}`, receipt.platform);
    assert.equal(image.Config.User, "node");
    assert.equal(image.Config.WorkingDir, "/app");
    assert.deepEqual(image.Config.Cmd, ["node", "src/worker.ts"]);
    command([
      "tag",
      image.Id,
      process.env.LUX_WORKER_IMAGE_TAG || "lux-worker:test",
    ]);
  } else if (process.argv[2] === "prefetch-worker")
    execFileSync(
      "podman",
      [
        "build",
        "--platform",
        "linux/amd64",
        "--label",
        `org.opencontainers.image.revision=${productionBuildIdentity().sha}`,
        "-f",
        "Dockerfile.worker",
        "-t",
        "lux-worker:test",
        ".",
      ],
      { stdio: "inherit" },
    );
  else throw Error("Choose build, prefetch-worker, or load-worker.");
}
