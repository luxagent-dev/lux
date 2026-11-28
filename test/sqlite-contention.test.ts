// Failures: another Lux process briefly owns the write lock and loses an event;
// a writer never releases its lock and the local command hangs indefinitely.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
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
        await once(child.stdout!, "data");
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
