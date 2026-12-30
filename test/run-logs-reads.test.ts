// Failures: the log page reads the whole run although it shows none of it; a
// missing run, or another account's run, opens or gives a different error; the
// log loses evidence or bugs; other run pages stop checking the run.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";

test("the log page does not read the run", { timeout: 120000 }, async (t) => {
  const f = await pageFixture();
  try {
    const run = (owner?: string) =>
      f.save(
        "run",
        {
          state: "completed",
          completedAt: new Date().toISOString(),
          snapshot: { project: { id: randomUUID() }, agent: {} },
        },
        owner,
      );
    const id = await run();
    await f.save("evidence", {
      runId: id,
      phase: "explore",
      kind: "http",
      contextId: id,
      action: { method: "GET", url: "https://shop.example.com/cart" },
      observation: { status: 500 },
    });
    const read = await f.waits(t, `/runs/${id}/logs`);
    assert.equal(read.result.status, 200);
    const { logs } = await read.result.json();
    assert.deepEqual(
      logs.map((log: { type: string; status: number }) => [
        log.type,
        log.status,
      ]),
      [["http", 500]],
    );
    assert(
      !read.statements.some(
        (sql) =>
          sql ===
          "SELECT data FROM lux_records WHERE owner=$1 AND kind=$2 AND id=$3",
      ),
    );
    const theirs = await run(person());
    for (const missing of [randomUUID(), theirs, "abc"])
      for (const page of ["logs", "trace", "cost", "diagnostics"])
        await assert.rejects(
          f.open(`/runs/${missing}/${page}`),
          { status: 404, message: "run not found." },
          page,
        );
    await assert.rejects(f.open(`/runs/${id}/logs`, { method: "POST" }), {
      status: 404,
    });
  } finally {
    t.mock.restoreAll();
    await f.close();
  }
});
