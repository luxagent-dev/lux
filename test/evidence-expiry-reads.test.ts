// Failures: every page that reads a run's evidence stops a second time to ask
// whether it expired; expired evidence is shown; evidence inside the saved
// period, or from a run that is still going, is hidden; another account's period
// is used; a run without evidence or a missing run gives a different answer.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { PostgresStore } from "../src/postgres.ts";
import { queryWaits } from "./query-waits.ts";

const daysAgo = (days: number) =>
  new Date(Date.now() - days * 86400000).toISOString();

test(
  "a run's evidence and its expiry are read together",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const run = (data: object, owner = f.workspace) =>
        f.save("run", { snapshot: { project: {}, agent: {} }, ...data }, owner);
      const saveEvidence = async (runId: string, owner = f.workspace) => {
        const ids: string[] = [];
        for (const url of ["https://a.test/", "https://b.test/"])
          ids.push(
            await f.save(
              "evidence",
              {
                runId,
                phase: "explore",
                kind: "http",
                contextId: runId,
                action: { method: "GET", url },
                observation: {},
              },
              owner,
            ),
          );
        return ids;
      };
      const ids = async (store: PostgresStore, runId: string) =>
        (await store.forRun("evidence", runId, false)).map((item) => item.id);
      await f.pool.query(
        "INSERT INTO lux_evidence_retention(owner,days) VALUES($1,10)",
        [f.workspace],
      );
      const recent = await run({ state: "completed", completedAt: daysAgo(9) });
      const saved = await saveEvidence(recent);
      await f.store.forRun("evidence", recent, false);
      const read = await queryWaits(t, () => ids(f.store, recent));
      assert.deepEqual(read.result, saved);
      assert.equal(read.waits, 1);
      assert.deepEqual(
        (
          await f.store.forRun("evidence", recent, false, { ids: [saved[1]!] })
        ).map((item) => item.id),
        [saved[1]],
      );

      for (const state of ["completed", "stopped", "failed", "blocked"]) {
        const old = await run({ state, completedAt: daysAgo(11) });
        await saveEvidence(old);
        assert.deepEqual(await ids(f.store, old), [], state);
        assert.deepEqual(await f.store.forRun("evidence", old), [], state);
      }
      const undated = await run({ state: "failed", createdAt: daysAgo(11) });
      await saveEvidence(undated);
      assert.deepEqual(await ids(f.store, undated), []);
      for (const state of ["running", "blocked"]) {
        const going = await run({ state, createdAt: daysAgo(40) });
        const live = await saveEvidence(going);
        assert.deepEqual(await ids(f.store, going), live, state);
      }
      const old = await run({ state: "completed", completedAt: daysAgo(11) });
      const event = await f.save("event", { runId: old, message: "Started" });
      assert.deepEqual(
        (await f.store.forRun("event", old)).map((item) => item.id),
        [event],
      );

      const other = new PostgresStore(person(), f.pool);
      const theirs = await run(
        { state: "completed", completedAt: daysAgo(11) },
        other.owner,
      );
      const kept = await saveEvidence(theirs, other.owner);
      assert.deepEqual(await ids(other, theirs), kept);
      const past = await run(
        { state: "completed", completedAt: daysAgo(31) },
        other.owner,
      );
      await saveEvidence(past, other.owner);
      assert.deepEqual(await ids(other, past), []);

      assert.deepEqual(
        await ids(
          f.store,
          await run({ state: "completed", completedAt: daysAgo(1) }),
        ),
        [],
      );
      for (const missing of [randomUUID(), theirs])
        await assert.rejects(ids(f.store, missing), {
          status: 404,
          message: "run not found.",
        });
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
