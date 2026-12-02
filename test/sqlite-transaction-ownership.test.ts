// Failures: an unrelated operation joins another callback's transaction; reads
// leak uncommitted state; a detached callback reuses an expired transaction;
// nested work deadlocks; a rejected callback leaves the next transaction stuck.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/sqlite-store.ts";
import { projectSchema } from "../src/domain.ts";

test("SQLite rejects unrelated access until its transaction finishes", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-sqlite-ownership-"));
  const store = new Store(root);
  const project = projectSchema.parse({
    name: "Saved",
    origin: "https://target.test",
  });
  const saved = store.insert("project", project);
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  try {
    const transaction = store.transaction(async () => {
      store.update("project", saved.id, { name: "Uncommitted" });
      await store.transaction(async () =>
        assert.equal(store.get("project", saved.id).name, "Uncommitted"),
      );
      enter();
      await gate;
      throw new Error("Rollback fixture");
    });
    await entered;
    try {
      const busy = (error: unknown) =>
        error instanceof Error &&
        /busy/i.test(error.message) &&
        (error as { status?: number }).status === 503;
      assert.throws(() => store.insert("project", project), busy);
      assert.throws(() => store.get("project", saved.id), busy);
      assert.throws(
        () => store.update("project", saved.id, { name: "Other" }),
        busy,
      );
      assert.throws(() => store.remove("project", saved.id), busy);
      assert.throws(() => store.claim("other"), busy);
      assert.throws(() => store.close(), busy);
    } finally {
      release();
      await assert.rejects(transaction, /Rollback fixture/);
    }
    assert.equal(store.get("project", saved.id).name, "Saved");
    const next = await store.transaction(async () =>
      store.insert("project", project),
    );
    assert.equal(store.get("project", next.id).id, next.id);
    assert.equal(store.list("project").length, 2);
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/sqlite-transaction-ownership.json",
      JSON.stringify(
        {
          command: "node --test test/sqlite-transaction-ownership.test.ts",
          unrelatedOperationsRejected: 6,
          nestedTransactionPassed: true,
          rollbackPreservedOriginal: true,
          nextTransactionSaved: true,
        },
        null,
        2,
      ),
    );
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("SQLite rejects detached work after its transaction ends", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-sqlite-expired-"));
  const store = new Store(root);
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let detached!: Promise<void>;
  try {
    await store.transaction(async () => {
      detached = (async () => {
        await gate;
        store.event("run", "Too late");
      })();
    });
    release();
    await assert.rejects(detached, /transaction.*(finished|active)|expired/i);
    assert.deepEqual(store.list("event"), []);
    await store.transaction(async () => store.event("run", "Current"));
    assert.equal(store.list("event").length, 1);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
