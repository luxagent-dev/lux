// Failures: opening a bug that somebody already read takes the account lock and
// waits for other saves; the first open isn't saved, or its time changes later;
// two people, or two tabs, that open it at once lose a mark; a missing bug, or
// one from another workspace, is marked; a person who may only read is allowed.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";

test(
  "opening a bug again does not lock the account",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const id = await f.save("finding", {
        runId: randomUUID(),
        projectId: randomUUID(),
        title: "Cart fails",
        status: "confirmed",
      });
      const colleague = person(),
        viewer = person();
      await f.join(colleague, "admin");
      await f.join(viewer, "viewer");
      const read = async (actor = f.boss) =>
        (await f.open(`/findings/${id}/read`, { actor, method: "PUT" })).json();
      const [one, two, three] = await Promise.all([
        read(),
        read(),
        read(colleague),
      ]);
      assert.equal(one.id, id);
      assert.equal(one.readAt, two.readAt);
      const marks = async () =>
        (await f.store.get("finding", id)).readBy as Record<string, string>;
      const saved = {
        [f.boss.slice("clerk:".length)]: one.readAt,
        [colleague.slice("clerk:".length)]: three.readAt,
      };
      assert.deepEqual(await marks(), saved);

      const holder = await f.db.pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
          [f.workspace],
        );
        const again = await Promise.race([
          read(),
          new Promise((resolve) => setTimeout(resolve, 3000, "waited")),
        ]);
        assert.deepEqual(again, one);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
      const open = await f.waits(t, `/findings/${id}/read`, { method: "PUT" });
      assert.deepEqual(await open.result.json(), one);
      assert(!open.statements.includes("BEGIN"));
      assert.deepEqual(await marks(), saved);

      const elsewhere = await f.save(
        "finding",
        { title: "Theirs", runId: randomUUID() },
        person(),
      );
      for (const missing of [randomUUID(), elsewhere])
        await assert.rejects(
          f.open(`/findings/${missing}/read`, { method: "PUT" }),
          { status: 404 },
        );
      await assert.rejects(read(viewer), { status: 403 });
      assert.deepEqual(await marks(), saved);
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
