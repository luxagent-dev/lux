import test from "node:test";
import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localCli } from "../src/local-cli.ts";
import { DEFAULT_MODEL } from "../src/models.ts";
import { Store } from "../src/sqlite-store.ts";

test(
  "the local database needs a private file and a directory protected from other writers",
  { skip: process.platform === "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lux-sqlite-permissions-"));
    try {
      const fix = /chmod go-w <folder>/;
      const shared = join(root, "shared");
      await mkdir(shared);
      for (const mode of [0o770, 0o702]) {
        await chmod(shared, mode);
        assert.throws(() => {
          new Store(shared).close();
        }, fix);
        await assert.rejects(
          localCli([
            "run",
            "https://example.com",
            "--model",
            DEFAULT_MODEL,
            "--output",
            shared,
          ]),
          fix,
        );
        assert.deepEqual(await readdir(shared), []);
        assert.equal((await stat(shared)).mode & 0o777, mode);
      }

      const linked = join(root, "linked");
      const fixture = join(root, "different-file");
      await mkdir(linked, { mode: 0o700 });
      await writeFile(fixture, "untouched");
      await chmod(fixture, 0o644);
      await symlink(fixture, join(linked, "lux.sqlite"));
      assert.throws(() => {
        new Store(linked).close();
      }, /lux\.sqlite cannot be a symbolic link/);
      assert.equal(await readFile(fixture, "utf8"), "untouched");
      assert.equal((await stat(fixture)).mode & 0o777, 0o644);

      const invalid = join(root, "invalid");
      const folder = join(invalid, "lux.sqlite");
      await mkdir(folder, { recursive: true, mode: 0o700 });
      assert.throws(() => {
        new Store(invalid).close();
      }, /must be a regular file/);
      assert.equal((await stat(folder)).mode & 0o777, 0o700);

      const privateDirectory = join(root, "private");
      const original = new Store(privateDirectory);
      try {
        original.event("run", "Keep saved records");
        assert.equal(
          (await stat(join(privateDirectory, "lux.sqlite"))).mode & 0o777,
          0o600,
        );
      } finally {
        original.close();
      }
      await chmod(join(privateDirectory, "lux.sqlite"), 0o644);
      await chmod(privateDirectory, 0o770);
      for (const command of ["status", "stop"])
        await assert.rejects(localCli([command, privateDirectory]), fix);
      await chmod(privateDirectory, 0o750);
      const reopened = new Store(privateDirectory);
      try {
        assert.equal(
          (await stat(join(privateDirectory, "lux.sqlite"))).mode & 0o777,
          0o600,
        );
        assert.equal(reopened.list("event")[0]?.message, "Keep saved records");
      } finally {
        reopened.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
