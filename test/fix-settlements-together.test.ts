// Failures: one customer's slow issue tracker holds up everyone's fix results;
// a customer's own results are reported out of order or at the same time; a
// result is settled or reported twice; one failed report stops the others; it
// returns while some are still being reported.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { settleFixRequests } from "../src/fix-request.ts";
import { pageFixture, person } from "./page-fixture.ts";
import { workTogether } from "./work-together.ts";

test("fix results of several customers are settled together", async (t) => {
  const f = await pageFixture();
  t.mock.method(console, "error", () => {});
  const owners = Array.from({ length: 4 }, person);
  let clock = Date.now() - 600000;
  const add = async (owner: string) => {
    const requestedAt = new Date((clock += 1000)).toISOString();
    const finding = await f.save(
      "finding",
      {
        title: "Broken",
        status: "confirmed",
        projectId: randomUUID(),
        fixRequest: { requestedAt, requestedBy: owner },
      },
      owner,
    );
    await f.save(
      "run",
      {
        state: "failed",
        createdAt: new Date(clock + 500).toISOString(),
        completedAt: new Date(clock + 800).toISOString(),
        nativeCheck: { findingId: finding },
      },
      owner,
    );
    return finding;
  };
  const settled = async () =>
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM lux_records WHERE kind='finding' AND data->'fixRequest' ? 'settledAt'",
      )
    ).rows[0].n;
  try {
    const mine: string[] = [await add(owners[0]!), await add(owners[0]!)];
    for (const owner of owners.slice(1)) await add(owner);
    const open = new Set<string>();
    const reported: string[] = [];
    const reports = workTogether();
    reports.expect(3);
    const report = async (store: { owner: string }, finding: string) => {
      assert(!open.has(store.owner), "One customer goes one at a time.");
      open.add(store.owner);
      await reports.work();
      open.delete(store.owner);
      reported.push(finding);
      if (finding === mine[0]) throw new Error("The tracker is down.");
    };
    assert.equal(await settleFixRequests(20, report), 5);
    assert.equal(open.size, 0);
    assert.equal(reports.most, 3);
    assert.equal(await settled(), 5);
    assert.equal(new Set(reported).size, 5);
    assert.deepEqual(
      reported.filter((id) => mine.includes(id)),
      mine,
    );

    // Two ticks at once settle and report each result once.
    reported.length = 0;
    open.clear();
    for (const owner of owners.slice(1)) await add(owner);
    const count = async (_store: unknown, finding: string) => {
      reported.push(finding);
    };
    await Promise.all([
      settleFixRequests(20, count),
      settleFixRequests(20, count),
    ]);
    assert.equal(reported.length, 3);
    assert.equal(await settled(), 8);
    assert.equal(await settleFixRequests(20, count), 0);
  } finally {
    await f.close();
  }
});
