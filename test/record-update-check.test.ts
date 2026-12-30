// Failures: saving a change to a bug, coverage or resource asks twice whether its
// run's data is being deleted, or asks at all for a personal account; a change is
// saved while the data is deleted; a deletion that still waits for its run blocks
// the change; another run's or account's deletion blocks it; a missing record, or
// evidence, can be changed.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { queryWaits } from "./query-waits.ts";
import { PostgresStore } from "../src/postgres.ts";

test("a changed record checks its run once", { timeout: 120000 }, async (t) => {
  const f = await pageFixture();
  try {
    const own = new PostgresStore(person(), f.pool);
    const kinds = ["finding", "coverage", "resource"] as const;
    const checks = (statements: string[]) =>
      statements.filter(
        (sql) =>
          sql.includes("lux_run_data_deletions") || sql.includes("run_id"),
      ).length;
    const boss = person();
    const other = (
      await (
        await f.open("/workspaces", {
          actor: boss,
          owner: boss,
          method: "POST",
          body: { name: "Other" },
        })
      ).json()
    ).owner;
    const deletion = (
      runId: string,
      state: string,
      started: boolean,
      owner = f.workspace,
    ) =>
      f.pool.query(
        `INSERT INTO lux_run_data_deletions(id,owner,run_id,requested_by,state,deletion_started_at)
           VALUES($1,$2,$3,'user_owner',$4,CASE WHEN $5 THEN now() END)`,
        [randomUUID(), owner, runId, state, started],
      );
    const deleted = randomUUID(),
      done = randomUUID(),
      begun = randomUUID(),
      waiting = randomUUID(),
      kept = randomUUID();
    await deletion(deleted, "deleting", true);
    await deletion(done, "complete", true);
    await deletion(begun, "stopping", true);
    await deletion(waiting, "stopping", false);
    // Another company's deletion says nothing about this one's run.
    await deletion(kept, "deleting", true, other);
    for (const kind of kinds) {
      const change = async (store: PostgresStore, runId: string) => {
        const id = await f.save(kind, { runId, title: "Old" }, store.owner);
        const saved = async () =>
          (await store.get(kind, id)) as unknown as Record<string, unknown>;
        const { statements } = await queryWaits(
          t,
          () =>
            store
              .update(kind, id, { title: "New" } as never)
              .catch((error: { status?: number; message: string }) => {
                assert.equal(error.status, 410);
                assert.equal(error.message, "Run data is being deleted.");
              }),
          0,
        );
        return { title: (await saved()).title, checks: checks(statements) };
      };
      for (const runId of [deleted, done, begun])
        assert.equal((await change(f.store, runId)).title, "Old", kind);
      for (const runId of [waiting, kept])
        assert.deepEqual(
          await change(f.store, runId),
          { title: "New", checks: 1 },
          kind,
        );
      // Only a company deletes one run's data by itself.
      assert.deepEqual(
        await change(own, deleted),
        { title: "New", checks: 0 },
        kind,
      );
      for (const store of [f.store, own])
        await assert.rejects(
          store.update(kind, randomUUID(), { title: "New" } as never),
          { status: 404, message: `${kind} not found.` },
        );
    }
    const loose = await f.save("finding", { title: "Old" });
    assert.equal(
      (await f.store.update("finding", loose, { title: "New" })).title,
      "New",
    );
    const evidence = await f.save("evidence", { runId: kept });
    await assert.rejects(
      f.store.update("evidence", evidence, { kind: "http" }),
      /immutable/,
    );
  } finally {
    t.mock.restoreAll();
    await f.close();
  }
});
