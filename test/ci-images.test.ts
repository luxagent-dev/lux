// Failures: the self-hosted image is built with a Bun that its own build step
// refuses; the worker is built on a tag that can move; a sign-in or network error
// passes for missing packages; the tests get an image of another commit; the test
// machine publishes something; packages go to a public or foreign registry; new
// packages are not reported, so every later release builds them again.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dependencyCacheHit } from "../scripts/ci-images.mjs";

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
  Id: digest, Os: "linux", Architecture: "amd64",
  RepoDigests: ["ghcr.io/luxagent-dev/lux-ci-worker@" + digest],
  Config: {
    Labels: { "org.opencontainers.image.revision": process.env.IMAGE_SHA },
    User: "node", WorkingDir: "/app", Cmd: ["node", "src/worker.ts"],
  },
}]));
if (args[0] === "pull" && process.env.PULL_ERROR) {
  console.error(process.env.PULL_ERROR);
  process.exit(125);
}
if (args[0] === "build")
  fs.appendFileSync(process.env.IMAGE_CALLS + ".builds", args.join(" ") + "\\n");
if (args[0] === "images") console.log("[]");
if (args[0] === "push") {
  fs.appendFileSync(process.env.IMAGE_CALLS, (args.at(-1).includes(":deps-") ? "deps" : "worker") + "\\n");
  fs.writeFileSync(args[args.indexOf("--digestfile") + 1], digest);
}
`,
    { mode: 0o755 },
  );

  const environment = (extra: Record<string, string>) => ({
    ...process.env,
    PATH: root + ":" + process.env.PATH,
    IMAGE_CALLS: calls,
    IMAGE_SHA: sha,
    GH_TOKEN: "synthetic-registry-token",
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "luxagent-dev/lux",
    GITHUB_REF: "refs/heads/main",
    LUX_CI_DIAGNOSTIC: "false",
    CANDIDATE: sha,
    ...extra,
  });
  const images = (args: string[], extra: Record<string, string>) =>
    execFileSync(
      process.execPath,
      [
        "--import",
        join(root, "linux.mjs"),
        resolve("scripts/ci-images.mjs"),
        ...args,
      ],
      {
        cwd: root,
        env: environment(extra),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10000,
      },
    );

  // The machine that tests the worker builds it, and never publishes.
  const base = `ghcr.io/luxagent-dev/lux-ci-worker@sha256:${"a".repeat(64)}`;
  const tested = (extra: Record<string, string> = {}) => {
    writeFileSync(calls, "");
    writeFileSync(calls + ".builds", "");
    images(["load-worker"], { LUX_CI_COLD_CACHE: "false", ...extra });
    assert.equal(readFileSync(calls, "utf8"), "");
    const saved = JSON.parse(
      readFileSync(join(root, "test-results/ci-worker-image.json"), "utf8"),
    );
    assert.equal(saved.sha, sha);
    return {
      reused: saved.reused,
      build: readFileSync(calls + ".builds", "utf8"),
    };
  };
  const reused = tested();
  assert.equal(reused.reused, true);
  assert.match(reused.build, new RegExp(`--build-arg WORKER_BASE=${base}`));
  for (const missing of [
    { PULL_ERROR: "manifest unknown: not found" },
    { LUX_CI_COLD_CACHE: "true" },
  ] as Record<string, string>[]) {
    const built = tested(missing);
    assert.equal(built.reused, false);
    assert.doesNotMatch(built.build, /WORKER_BASE/);
  }
  assert.throws(() => tested({ PULL_ERROR: "unauthorized" }), /lookup failed/);
  assert.throws(
    () => tested({ IMAGE_SHA: "b".repeat(40) }),
    /from another commit/,
  );

  // Saving new packages checks the package first, and uploads nothing else.
  for (const [states, expected, error] of [
    ["public", ["metadata"], /CI images must remain private/],
    ["wrong-owner", ["metadata"], /373232872/],
    ["missing", ["metadata"], /Command failed/],
    [
      "private,public",
      ["metadata", "deps", "metadata"],
      /CI images must remain private/,
    ],
    ["private,private", ["metadata", "deps", "metadata"], null],
  ] as const) {
    writeFileSync(calls, "");
    const run = () =>
      images(["publish-dependencies"], { PACKAGE_STATES: states });
    if (error) assert.throws(run, error);
    else run();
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
