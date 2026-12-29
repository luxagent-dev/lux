// Failures: another Lux process briefly owns the write lock and loses an event;
// a writer never releases its lock and the local command hangs indefinitely.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdtemp,
  rm,
  mkdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/sqlite-store.ts";

test("local event writes wait for another process and bound persistent contention", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-sqlite-contention-"));
  const store = new Store(root);
  const results: object[] = [];
  try {
    for (const persistent of [false, true]) {
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import {DatabaseSync} from 'node:sqlite';
        const db = new DatabaseSync(process.argv[1]);
        db.exec('BEGIN IMMEDIATE');
        process.stdout.write('locked');
        setTimeout(() => { db.exec('COMMIT'); db.close(); }, ${persistent ? 10000 : 250});
      `,
          join(root, "lux.sqlite"),
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      const exited = once(child, "exit");
      try {
        await once(child.stdout, "data");
        const start = Date.now();
        if (persistent) {
          assert.throws(() => store.event("run", "lock-check"), /locked/);
          assert(Date.now() - start < 8000, "Lock wait exceeded the bound");
        } else {
          store.event("run", "lock-check");
          assert.equal(store.list("event").length, 1);
        }
        results.push({
          persistent,
          elapsedMs: Date.now() - start,
          passed: true,
        });
      } finally {
        child.kill();
        await exited;
      }
    }
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/sqlite-contention.json",
      JSON.stringify(
        { command: "node --test test/sqlite-contention.test.ts", results },
        null,
        2,
      ),
    );
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "the local database needs a private file and a directory protected from other writers",
  { skip: process.platform === "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lux-sqlite-permissions-"));
    try {
      const shared = join(root, "shared");
      await mkdir(shared);
      await chmod(shared, 0o770);
      assert.throws(() => {
        new Store(shared).close();
      }, /only you can write to/);
      await assert.rejects(lstat(join(shared, "lux.sqlite")), {
        code: "ENOENT",
      });

      const linked = join(root, "linked");
      const fixture = join(root, "different-file");
      await mkdir(linked);
      await writeFile(fixture, "", { mode: 0o644 });
      await chmod(fixture, 0o644);
      await symlink(fixture, join(linked, "lux.sqlite"));
      assert.throws(() => {
        new Store(linked).close();
      }, /symlink|symbolic link/i);
      assert.equal((await stat(fixture)).mode & 0o777, 0o644);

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
