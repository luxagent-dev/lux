import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkedSourceSha } from "./checked-source.mjs";
import { get, list } from "./ci-store.mjs";

const directory = "test-results/worker-cache";
const statePath = "test-results/ci-worker-cache.json";
// The dependency-free inventory step copies scripts without src, so this file
// cannot import src/repository.ts.
const repository = "luxagent-dev/lux";
const execute = (command, args, options = {}) =>
  execFileSync(command, args, {
    encoding: "utf8",
    timeout: 60000,
    ...options,
  });
// Blobless checkouts may fetch objects while reading historical files. Keep
// the same transient authentication on reads as on the explicit source fetch.
const history = (args, options = {}) =>
  execute(
    "git",
    [
      "-c",
      "credential.helper=",
      "-c",
      "credential.https://github.com.helper=!gh auth git-credential",
      ...args,
    ],
    options,
  );
export function workerDependencyInputs(sha, cwd = process.cwd()) {
  assert.match(sha, /^[a-f0-9]{40}$/);
  const recipe = history(["show", `${sha}:Dockerfile.worker`], { cwd });
  // Additional inputs or source-dependent build commands require a normal build.
  if (
    !/COPY src \.\/src\nUSER node\nCMD \["node","src\/worker.ts"\]\s*$/.test(
      recipe,
    ) ||
    recipe
      .split("\n")
      .filter((line) => line.startsWith("WORKDIR "))
      .join("\n") !== "WORKDIR /app" ||
    recipe
      .split("\n")
      .filter((line) => line.startsWith("COPY "))
      .join("\n") !==
      "COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun\nCOPY package.json bun.lock ./\nCOPY patches ./patches\nCOPY src ./src"
  )
    return null;
  const entries = history(
    [
      "ls-tree",
      "-r",
      sha,
      "--",
      "Dockerfile.worker",
      "package.json",
      "bun.lock",
      "patches",
      ".dockerignore",
      ".containerignore",
    ],
    { cwd },
  );
  for (const path of ["Dockerfile.worker", "package.json", "bun.lock"])
    assert(entries.includes(`\t${path}\n`), `Missing worker input ${path}.`);
  const manifest = JSON.parse(
    history(["show", `${sha}:package.json`], { cwd }),
  );
  // This install ignores lifecycle scripts and the worker starts Node directly.
  // UI test commands cannot change dependencies. The current manifest is copied
  // into the rebased image below so even those commands never remain stale.
  // Only this audited dependency-only Dockerfile.worker may ignore scripts.
  // Any recipe edit retains the full manifest until its behavior is reviewed.
  // Match bytes rather than partially interpreting Dockerfile or shell syntax.
  if (
    [
      "7a1bb13cfe92f76febc05d4d7c5075f42b0fb06ae006bf0947de9c48c14e3981",
      "e9acd921a995ddc357e15e6bd04349ca06d184aa4d69872f50cf157099130fc2",
      "320cdf323c524e21436685abd45acec4e281e036c07f07796abe2c43b18aca29",
      "5fc9bcc14e059f1bda5ffb4de6f732213f03d0ea6574362c8498af33e7d92156",
      "6c68b718632bb3266a71962bde1f949bb5454a51d34e9aa59a773cf7eb1d6ae5",
    ].includes(createHash("sha256").update(recipe).digest("hex"))
  )
    delete manifest.scripts;
  return createHash("sha256")
    .update(entries.replace(/^.*\tpackage\.json\n/m, ""))
    .update("\npackage.json:")
    .update(JSON.stringify(manifest))
    .digest("hex");
}
export async function validateWorkerCache(
  { receipt, verification, budget },
  expected,
  archive,
) {
  assert.match(receipt.sha, /^[a-f0-9]{40}$/);
  assert.match(receipt.archiveSha256, /^[a-f0-9]{64}$/);
  assert.match(receipt.workerId, /^(?:sha256:)?[a-f0-9]{64}$/);
  assert.equal(receipt.runId, expected.runId);
  assert.equal(receipt.runAttempt, expected.runAttempt);
  assert.equal(verification.sourceSha, receipt.sha);
  assert.equal(budget.sourceSha, receipt.sha);
  assert.equal(
    budget.correctnessPassed,
    true,
    "Cached runtime validation did not pass.",
  );
  assert(
    verification.stages.length > 0 &&
      verification.stages.every(
        (stage) => stage.state === "passed" && stage.exitCode === 0,
      ),
  );
  assert(
    verification.stages.some((stage) =>
      stage.args.includes("test/local-infrastructure.ts"),
    ),
    "Real worker validation is required.",
  );
  if (archive) {
    const hash = createHash("sha256");
    for await (const part of createReadStream(archive)) hash.update(part);
    assert.equal(
      hash.digest("hex"),
      receipt.archiveSha256,
      "Cached worker archive changed.",
    );
  }
}
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
const api = (path) =>
  JSON.parse(execute("gh", ["api", `repos/${repository}/${path}`]));

export async function restoreWorkerCache() {
  if (process.env.GITHUB_ACTIONS !== "true" || !process.env.GH_TOKEN) return;
  const sourceSha = checkedSourceSha();
  assert(sourceSha);
  const inputs = workerDependencyInputs(sourceSha);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  if (!inputs) {
    await writeFile(
      statePath,
      JSON.stringify({
        state: "miss",
        sourceSha,
        reason: "unsupported-recipe",
      }) + "\n",
    );
    return;
  }
  const runs = api(
    "actions/workflows/queue-integration.yml/runs?per_page=10",
  ).workflow_runs;
  for (const run of runs.filter(
    (run) =>
      run.status === "completed" &&
      run.event === "workflow_dispatch" &&
      run.head_branch === "main",
  )) {
    const artifacts = await list(run.id).catch(() => []);
    const artifact = artifacts.find(
      (item) => !item.expired && /^queue-receipt-[a-f0-9]{40}$/.test(item.name),
    );
    if (!artifact) continue;
    const attempt = resolve(directory, String(run.id));
    await get(run.id, artifact.name, attempt, { expected: ["receipt.json"] });
    const receipt = await read(`${attempt}/receipt.json`);
    assert.equal(receipt.sha, artifact.name.slice("queue-receipt-".length));
    try {
      history(["cat-file", "-e", `${receipt.sha}^{commit}`], {
        stdio: "ignore",
      });
    } catch {
      try {
        history([
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          "origin",
          receipt.sha,
        ]);
      } catch {
        console.log(
          `Skipped cached worker ${run.id}: source history is unavailable.`,
        );
        continue;
      }
    }
    let cachedInputs;
    try {
      cachedInputs = workerDependencyInputs(receipt.sha);
    } catch {
      console.log(
        `Skipped cached worker ${run.id}: source inputs are unavailable.`,
      );
      continue;
    }
    if (cachedInputs !== inputs) continue;
    const acceptance = `queue-acceptance-runtime-0-${receipt.sha}`;
    const worker = `queue-worker-${receipt.sha}`;
    if (
      ![acceptance, worker].every((name) =>
        artifacts.some((item) => item.name === name && !item.expired),
      )
    )
      continue;
    await get(run.id, acceptance, `${attempt}/acceptance`, {
      select: ["test-results/verification.json", "test-results/ci-budget.json"],
    });
    const verification = await read(
      `${attempt}/acceptance/test-results/verification.json`,
    );
    // Rebase only original builds, so repeated cache hits cannot accumulate
    // source layers or eventually exceed the container image layer limit.
    if (
      !verification.stages.some(
        (stage) =>
          stage.command === "podman" &&
          stage.args[0] === "build" &&
          stage.args.includes("Dockerfile.worker"),
      )
    )
      continue;
    const budget = await read(
      `${attempt}/acceptance/test-results/ci-budget.json`,
    );
    const validation = { receipt, verification, budget };
    const expected = { runId: run.id, runAttempt: run.run_attempt };
    await validateWorkerCache(validation, expected);
    await get(run.id, worker, `${attempt}/image`, {
      expected: ["receipt.json", "worker.oci"],
    });
    assert.deepEqual(await read(`${attempt}/image/receipt.json`), receipt);
    const archive = `${attempt}/image/worker.oci`;
    await validateWorkerCache(validation, expected, archive);
    await writeFile(
      statePath,
      JSON.stringify(
        {
          state: "validated",
          sourceSha,
          inputs,
          archive,
          expected,
          ...validation,
        },
        null,
        2,
      ) + "\n",
    );
    console.log(
      `Restored worker dependencies from runtime validation ${run.id}.`,
    );
    return;
  }
  await rm(directory, { recursive: true, force: true });
  await writeFile(
    statePath,
    JSON.stringify({ state: "miss", sourceSha, inputs }) + "\n",
  );
}

async function loadWorkerCache(tag) {
  const state = await read(statePath);
  assert.equal(state.state, "validated");
  assert.equal(state.sourceSha, checkedSourceSha());
  assert.equal(state.inputs, workerDependencyInputs(state.sourceSha));
  await validateWorkerCache(state, state.expected, state.archive);
  const engine = process.env.LUX_CONTAINER_ENGINE || "podman";
  assert.equal(engine, "podman");
  let importDeadline = false;
  try {
    execute(engine, ["load", "--input", state.archive], { stdio: "inherit" });
  } catch (error) {
    // Podman can finish successfully while Node's synchronous deadline fires.
    // A zero exit alone is insufficient: the exact image must pass every
    // identity check below before it can be used or marked loaded.
    if (error.code !== "ETIMEDOUT" || error.status !== 0) throw error;
    importDeadline = true;
    console.warn(
      "Podman load exited zero at its deadline; verifying the exact cached image.",
    );
  }
  let image;
  try {
    [image] = JSON.parse(
      execute(engine, ["image", "inspect", state.receipt.workerId]),
    );
  } catch (error) {
    if (
      !importDeadline ||
      error.status !== 125 ||
      !String(error.stderr).includes("image not known")
    )
      throw error;
    await rm(directory, { recursive: true, force: true });
    await writeFile(
      statePath,
      JSON.stringify({
        state: "miss",
        sourceSha: state.sourceSha,
        inputs: state.inputs,
        reason: "incomplete-import",
      }) + "\n",
    );
    console.warn(
      "Cached image import is incomplete; a full source build is required.",
    );
    return;
  }
  assert.equal(
    image.Id.replace(/^sha256:/, ""),
    state.receipt.workerId.replace(/^sha256:/, ""),
  );
  assert.equal(
    image.Config.Labels["org.opencontainers.image.revision"],
    state.receipt.sha,
  );
  assert.equal(
    `${image.Os}/${image.Architecture}`,
    process.env.LUX_WORKER_PLATFORM || `linux/${process.arch}`,
  );
  assert.match(image.Id, /^(?:sha256:)?[a-f0-9]{64}$/);
  assert.equal(image.Config.WorkingDir, "/app");
  // Remove the complete old source tree, including deleted files, before copying
  // this candidate. Dependency layers and the production command remain inherited.
  const recipe = resolve(directory, "Containerfile");
  await writeFile(
    recipe,
    `FROM ${image.Id}\nUSER root\nRUN node -e 'require("node:fs").rmSync("/app/src",{recursive:true})'\nCOPY package.json /app/package.json\nCOPY src /app/src\nUSER node\n`,
  );
  execute(
    engine,
    [
      "build",
      "--label",
      `org.opencontainers.image.revision=${state.sourceSha}`,
      "-t",
      tag,
      "-f",
      recipe,
      ".",
    ],
    { stdio: "inherit" },
  );
  await rm(directory, { recursive: true, force: true });
  await writeFile(
    statePath,
    JSON.stringify({ ...state, state: "loaded" }, null, 2) + "\n",
  );
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  assert.equal(process.argv[2], "load");
  assert(process.argv[3]);
  await loadWorkerCache(process.argv[3]);
}
