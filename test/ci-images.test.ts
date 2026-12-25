// Failures: a mutable tag, wrong registry/platform/source, changed build inputs,
// a receipt from another integration attempt is reused for a release, or the
// self-hosted image is built with a Bun that its own build step refuses.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
