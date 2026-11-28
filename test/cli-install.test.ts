// Failure cases: unknown/unpinned selections, duplicates, empty plans, bad HTTP,
// altered release bytes, and archives executed before checksum verification.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { softwarePlanSchema, softwareSurface } from "../src/software-plan.ts";
import { installClis } from "../src/cli-install.ts";

test("catalog plans accept only unique supported versions", () => {
  const plan = softwarePlanSchema.parse({ clis: ["gh@2.106.0", "jq@1.8.2"] });
  assert.equal(softwareSurface(plan, "gh", ["api", "user"]), "command://gh/");
  assert.equal(
    softwareSurface(plan, "/workspace/lux-cli/bin/jq", ["."]),
    "command://jq/",
  );
  assert.equal(softwareSurface(plan, "stripe", []), "");
  for (const clis of [
    [],
    ["gh@latest"],
    ["gh@2.106.0", "gh@2.106.0"],
    ["curl@8.0.0"],
  ])
    assert.equal(softwarePlanSchema.safeParse({ clis }).success, false);
});
test("installer refuses HTTP failures and altered releases before writing binaries", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-cli-"));
  const original = globalThis.fetch;
  try {
    for (const response of [
      new Response("failed", { status: 503 }),
      new Response("not a release"),
    ]) {
      globalThis.fetch = async () => response;
      await assert.rejects(
        () => installClis(["jq@1.8.2"], directory, "amd64"),
        /download|checksum/i,
      );
      assert.deepEqual(await readdir(directory), []);
    }
  } finally {
    globalThis.fetch = original;
    await rm(directory, { recursive: true, force: true });
  }
});
