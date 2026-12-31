// Failures: an unrelated operation joins another callback's transaction; reads
// leak uncommitted state; a detached callback reuses an expired transaction;
// nested work deadlocks; a rejected callback leaves the next transaction stuck;
// a stale reservation or phase update overwrites a stop from another process.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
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

function runningRun(store: Store) {
  const id = randomUUID();
  store.db.prepare("INSERT INTO records VALUES ('run',?,?)").run(
    id,
    JSON.stringify({
      id,
      state: "running",
      actions: 0,
      deadline: Date.now() + 60000,
      phase: "explore",
    }),
  );
  return id;
}

test("local reservations and run patches roll back with their owning transaction", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lux-sqlite-reserve-"));
  const store = new Store(root);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const id = runningRun(store);
  await assert.rejects(
    store.transaction(async () => {
      store.reserveAction(id, false);
      const run = store.update("run", id, { phase: "verify" });
      assert.equal(run.actions, 1);
      throw new Error("Rollback fixture");
    }),
    /Rollback fixture/,
  );
  assert.equal(store.get("run", id).phase, "explore");
  assert.equal(store.get("run", id).actions, 0);
  store.reserveAction(id, false);
  assert.equal(store.get("run", id).actions, 1);
});

test("local reservations and run patches preserve a stop committed by another process", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lux-sqlite-stop-"));
  const store = new Store(root);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  for (const operation of ["reserve", "patch"]) {
    const id = runningRun(store);
    const stop = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import { DatabaseSync } from "node:sqlite";
        const connection = new DatabaseSync(process.argv[1]);
        connection.exec("BEGIN IMMEDIATE");
        connection.prepare("UPDATE records SET data=json_set(data,'$.state','stopping') WHERE id=?").run(process.argv[2]);
        process.stdout.write("stopping");
        setTimeout(() => { connection.exec("COMMIT"); connection.close(); }, 300);
      `,
        join(root, "lux.sqlite"),
        id,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const exited = once(stop, "exit");
    try {
      const first = await Promise.race([once(stop.stdout, "data"), exited]);
      assert.equal(String(first[0]), "stopping");
      if (operation === "reserve")
        assert.throws(
          () => store.reserveAction(id, false),
          /not accepting actions/,
        );
      else store.update("run", id, { phase: "verify" });
      assert.equal((await exited)[0], 0);
      const saved = store.get("run", id);
      assert.equal(saved.state, "stopping");
      assert.equal(saved.actions, 0);
      assert.equal(saved.phase, operation === "patch" ? "verify" : "explore");
      store.update("run", id, { state: "stopped" });
      assert.throws(
        () => store.reserveAction(id, false),
        /not accepting actions/,
      );
      assert.equal(store.get("run", id).actions, 0);
    } finally {
      stop.kill();
      await exited;
    }
  }
});
