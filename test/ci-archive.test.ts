// Real archive failure cases: a consumer starts before compression finishes,
// executable modes or linked runtime files are lost, or a partial archive from
// a failed producer replaces the last complete artifact.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  symlink,
  chmod,
  stat,
  rm,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { createArchive } from "../scripts/ci-archive.mjs";

test("real concurrent archives preserve extracted runtime files and producer failures", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-archive-"));
  try {
    await mkdir(join(root, "build"));
    await mkdir(join(root, "build/cache"));
    await writeFile(join(root, "build/run.js"), "checked runtime");
    await chmod(join(root, "build/run.js"), 0o755);
    await writeFile(join(root, "build/cache/transient"), "exclude");
    await symlink("run.js", join(root, "build/alias.js"));
    await Promise.all([
      createArchive("one.tgz", ["build"], {
        cwd: root,
        exclude: ["build/cache"],
      }),
      createArchive("two.tgz", ["build/run.js"], { cwd: root }),
    ]);
    await mkdir(join(root, "restored"));
    execFileSync("tar", [
      "-xzf",
      join(root, "one.tgz"),
      "-C",
      join(root, "restored"),
    ]);
    assert.equal(
      await readFile(join(root, "restored/build/alias.js"), "utf8"),
      "checked runtime",
    );
    assert.equal(
      (await stat(join(root, "restored/build/run.js"))).mode & 0o777,
      0o755,
    );
    await assert.rejects(
      readFile(join(root, "restored/build/cache/transient")),
    );
    const complete = await readFile(join(root, "one.tgz"));
    await assert.rejects(createArchive("one.tgz", ["missing"], { cwd: root }));
    assert.deepEqual(await readFile(join(root, "one.tgz")), complete);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
