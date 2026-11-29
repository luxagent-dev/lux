// Failures: a different source/tree/run/attempt or changed archive is reused;
// an incomplete build is accepted; existing build and test lanes lose their gate.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { validateProductionBuild } from "../scripts/ci-production-build.mjs";

test("production build artifacts require the exact source and workflow attempt", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-checked-build-"));
  const archive = join(root, "next-build.tgz");
  const identity = {
    sha: "a".repeat(40),
    tree: "b".repeat(40),
    runId: "123",
    runAttempt: "1",
    nodeMajor: 24,
  };
  const data = Buffer.from("immutable archive");
  await writeFile(archive, data);
  const receipt = {
    ...identity,
    passed: true,
    buildId: "compiled-build",
    archiveSha256: createHash("sha256").update(data).digest("hex"),
  };
  try {
    await validateProductionBuild(receipt, identity, archive);
    for (const change of [
      { sha: "c".repeat(40) },
      { tree: "d".repeat(40) },
      { runId: "124" },
      { runAttempt: "2" },
      { nodeMajor: 22 },
      { passed: false },
      { buildId: "" },
      { archiveSha256: "0".repeat(64) },
    ])
      await assert.rejects(
        validateProductionBuild({ ...receipt, ...change }, identity, archive),
      );
    await writeFile(archive, "changed archive");
    await assert.rejects(validateProductionBuild(receipt, identity, archive));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
