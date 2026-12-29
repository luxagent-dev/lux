// Failures: a mutable tag, wrong registry/platform/source, changed build inputs,
// a receipt from another integration attempt is reused for a release, or the
// self-hosted image is built with a Bun that its own build step refuses.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  validateImageReceipt,
  dependencyCacheHit,
} from "../scripts/ci-images.mjs";

test("dependency lookup accepts a pulled image and rebuilds only a missing manifest", () => {
  assert.equal(dependencyCacheHit(null), false);
  assert.equal(dependencyCacheHit({ status: 0, stderr: "" }), true);
  // A pull killed at its deadline can still exit 0 without the image.
  assert.throws(
    () =>
      dependencyCacheHit({
        status: 0,
        stderr: "",
        error: Object.assign(new Error("spawnSync podman ETIMEDOUT"), {
          code: "ETIMEDOUT",
        }),
      }),
    /lookup failed.*ETIMEDOUT/,
  );
  assert.equal(
    dependencyCacheHit({ status: 125, stderr: "manifest unknown: not found" }),
    false,
  );
  for (const stderr of [
    "unauthorized",
    "TLS handshake timeout",
    "connection refused",
  ])
    assert.throws(
      () => dependencyCacheHit({ status: 125, stderr }),
      /lookup failed/,
    );
});

test("image handoff accepts only an immutable digest bound to this exact build", () => {
  const identity = {
    sha: "a".repeat(40),
    tree: "b".repeat(40),
    runId: "42",
    runAttempt: "1",
  };
  const receipt = {
    ...identity,
    kind: "worker",
    inputs: "c".repeat(64),
    platform: "linux/amd64",
    image: `ghcr.io/luxagent-dev/lux-ci-worker@sha256:${"d".repeat(64)}`,
  };
  const expected = {
    ...identity,
    kind: "worker",
    inputs: receipt.inputs,
    repository: "ghcr.io/luxagent-dev/lux-ci-worker",
    platform: "linux/amd64",
  };
  validateImageReceipt(receipt, expected);
  for (const change of [
    { sha: "e".repeat(40) },
    { tree: "e".repeat(40) },
    { runId: "43" },
    { runAttempt: "2" },
    { inputs: "e".repeat(64) },
    { platform: "linux/arm64" },
    { kind: "discord" },
    { image: "ghcr.io/luxagent-dev/lux-ci-worker:latest" },
    { image: `ghcr.io/other/worker@sha256:${"d".repeat(64)}` },
  ])
    assert.throws(() =>
      validateImageReceipt({ ...receipt, ...change }, expected),
    );
});

// The image build runs the type check, which refuses an older Bun. Pull request
// checks do not build this image, so nothing else would show the mismatch.
test("the self-hosted image builds with the Bun this repository requires", async () => {
  const { packageManager } = JSON.parse(await readFile("package.json", "utf8"));
  const image = /^FROM docker\.io\/oven\/(bun):([\d.]+) AS bun$/m.exec(
    await readFile("Containerfile", "utf8"),
  );
  assert.equal(`${image?.[1]}@${image?.[2]}`, packageManager);
});

test("each worker image upload requires current private package metadata", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lux-image-privacy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = join(root, "calls");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet");
  for (const file of [
    "Dockerfile.worker",
    "package.json",
    "bun.lock",
    ".dockerignore",
  ])
    writeFileSync(join(root, file), readFileSync(file));
  git(
    "add",
    "--force",
    "Dockerfile.worker",
    "package.json",
    "bun.lock",
    ".dockerignore",
  );
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "--quiet",
    "-m",
    "Fixture",
  );
  const sha = git("rev-parse", "HEAD");
  writeFileSync(
    join(root, "linux.mjs"),
    'Object.defineProperty(process, "platform", { value: "linux" });',
  );
  writeFileSync(
    join(root, "gh"),
    `#!/usr/bin/env node
import * as fs from "node:fs";
const path = process.argv[3];
const base = "/orgs/luxagent-dev/packages/container/lux-ci-worker";
if (path.startsWith(base + "/versions?")) { console.log("[]"); process.exit(0); }
if (path !== base) process.exit(2);
const index = fs.readFileSync(process.env.IMAGE_CALLS, "utf8").split("metadata\\n").length - 1;
fs.appendFileSync(process.env.IMAGE_CALLS, "metadata\\n");
const state = process.env.PACKAGE_STATES.split(",")[index];
if (state === "missing") process.exit(1);
console.log(JSON.stringify({
  name: "lux-ci-worker", visibility: state === "wrong-owner" ? "private" : state,
  owner: { login: "luxagent-dev", id: state === "wrong-owner" ? 1 : 373232872 },
}));
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(root, "podman"),
    `#!/usr/bin/env node
import * as fs from "node:fs";
const args = process.argv.slice(2);
const digest = "sha256:" + "a".repeat(64);
if (args[0] === "image") console.log(JSON.stringify([{
  RepoDigests: ["ghcr.io/luxagent-dev/lux-ci-worker@" + digest],
}]));
if (args[0] === "images") console.log("[]");
if (args[0] === "push") {
  fs.appendFileSync(process.env.IMAGE_CALLS, (args.at(-1).includes(":deps-") ? "deps" : "worker") + "\\n");
  fs.writeFileSync(args[args.indexOf("--digestfile") + 1], digest);
}
`,
    { mode: 0o755 },
  );

  for (const [states, cold, expected, error] of [
    ["public", true, ["metadata"], /CI images must remain private/],
    ["wrong-owner", false, ["metadata"], /373232872/],
    ["missing", true, ["metadata"], /Command failed/],
    [
      "private,public",
      true,
      ["metadata", "deps", "metadata"],
      /CI images must remain private/,
    ],
    [
      "private,private,private",
      true,
      ["metadata", "deps", "metadata", "worker", "metadata"],
      null,
    ],
  ] as const) {
    writeFileSync(calls, "");
    const run = () =>
      execFileSync(
        process.execPath,
        [
          "--import",
          join(root, "linux.mjs"),
          resolve("scripts/ci-images.mjs"),
          "build",
          "worker",
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            PATH: root + ":" + process.env.PATH,
            IMAGE_CALLS: calls,
            PACKAGE_STATES: states,
            GH_TOKEN: "synthetic-registry-token",
            GITHUB_ACTIONS: "true",
            GITHUB_REPOSITORY: "luxagent-dev/lux",
            GITHUB_REF: "refs/heads/main",
            LUX_CI_DIAGNOSTIC: "false",
            CANDIDATE: sha,
            LUX_CI_COLD_CACHE: String(cold),
          },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 10000,
        },
      );
    if (error) assert.throws(run, error);
    else assert.match(run(), /Prepared worker image/);
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), expected);
  }
});

test("the server check needs the build and both Compose images", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lux-server-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = join(root, "calls");
  writeFileSync(
    join(root, "podman"),
    `#!/bin/sh
echo "$*" >> "$CALLS"
case "$*" in
  *"$FAIL"*) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  // The build changes how much processor time containers get. Not here.
  writeFileSync(join(root, "sudo"), "#!/bin/sh\n", { mode: 0o755 });
  const build = (runner: string, fail = "none") => {
    writeFileSync(calls, "");
    execFileSync(process.execPath, ["scripts/build-test-server.mjs"], {
      env: {
        ...process.env,
        PATH: root + ":" + process.env.PATH,
        CALLS: calls,
        FAIL: fail,
        RUNNER_ENVIRONMENT: runner,
      },
      stdio: "pipe",
    });
    return readFileSync(calls, "utf8").trim().split("\n").sort();
  };
  const args =
    "-f Containerfile --ignorefile Containerfile.dockerignore -t localhost/lux-server:dev .";
  assert.deepEqual(build("self-hosted"), ["build " + args]);
  const hosted = build("github-hosted");
  assert.equal(hosted.length, 3);
  assert.equal(hosted[0], "build --jobs=2 --layers=false --rm=false " + args);
  assert.match(hosted[1]!, /^pull docker\.io\/library\/postgres:/);
  assert.match(hosted[2]!, /^pull ghcr\.io\/coollabsio\/minio@/);
  for (const failure of ["build", "postgres", "minio"])
    assert.throws(
      () => build("github-hosted", failure),
      /podman (build|pull) failed/,
    );
});
