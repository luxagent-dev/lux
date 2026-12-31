// Failures: listing or searching runs unpacks each saved run again for every
// field it needs; the newest page or an idle account's active runs read the
// whole history; search, filters, order or paging in either direction change.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { workspaceHistory } from "../src/workspace-history.ts";

test("run lists unpack each saved run once", { timeout: 120000 }, async () => {
  const db = await performanceDatabase();
  process.env.DATABASE_URL = db.url;
  const pool = database();
  const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
  const save = async (kind: string, data: Record<string, unknown>) => {
    const id = randomUUID();
    await pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
      [store.owner, kind, id, { id, createdAt: "2026-03-01", ...data }],
    );
    return id;
  };
  // As large as real runs, which Postgres stores out of line.
  const report = randomBytes(6000).toString("base64");
  const statements: [string, unknown[] | undefined][] = [];
  const query = store.query.bind(store);
  store.query = async (...args: Parameters<typeof query>) => {
    statements.push(args as [string, unknown[] | undefined]);
    return query(...args);
  };
  const list = async (input: Record<string, unknown>) => {
    statements.length = 0;
    return workspaceHistory(store, { pageSize: 10, ...input });
  };
  // Blocks read by the last list.
  const blocks = async () => {
    let total = 0;
    for (const [sql, values] of statements.slice()) {
      const { rows } = await pool.query(
        "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql,
        values,
      );
      const plan = rows[0]["QUERY PLAN"][0].Plan;
      total += plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
    }
    return total;
  };
  try {
    const projectId = await save("project", { name: "Shop" });
    const agentId = await save("agent", { name: "Checkout", projectId });
    const states = ["completed", "failed", "stopped"];
    const runs: string[] = [];
    for (let index = 0; index < 300; index++)
      runs.unshift(
        await save("run", {
          agentId,
          state: states[index % 3],
          stopReason: index === 40 ? "Payment page timed out" : "Done",
          report,
          snapshot: { project: { id: projectId }, agent: { name: "Checkout" } },
        }),
      );
    await save("finding", { runId: runs[6], status: "confirmed" });
    await pool.query("ANALYZE lux_records");
    const ids = (page: { items: Record<string, unknown>[] }) =>
      page.items.map((item) => item.id);

    const first = await list({ kind: "run" });
    assert.deepEqual(ids(first), runs.slice(0, 10));
    assert.equal(first.items[6]!.newBugs, 1);
    const newest = await blocks();
    const second = await list({ kind: "run", cursor: first.nextCursor });
    assert.deepEqual(ids(second), runs.slice(10, 20));
    const back = await list({ kind: "run", cursor: second.previousCursor });
    assert.deepEqual(ids(back), runs.slice(0, 10));
    const failed = await list({ kind: "run", runOutcomes: ["failed"] });
    assert.deepEqual(
      ids(failed),
      runs.filter((_, index) => (299 - index) % 3 === 1).slice(0, 10),
    );
    const filters = {
      kind: "run",
      runType: "Scan",
      runState: "failed",
      startedFrom: "2026-02-28T00:00:00Z",
      startedBefore: "2026-03-02T00:00:00Z",
    };
    assert.deepEqual(ids(await list(filters)), ids(failed));
    assert.deepEqual(
      ids(await list({ ...filters, runResult: "No bugs found" })),
      [],
    );
    assert.deepEqual(
      ids(await list({ ...filters, startedBefore: "2026-02-28T00:00:00Z" })),
      [],
    );
    assert.deepEqual(
      ids(await list({ kind: "run", runResult: "Bugs found" })),
      [runs[6]],
    );
    const search = await list({ kind: "run", search: "timed out" });
    assert.deepEqual(ids(search), [runs[299 - 40]]);
    const searched = await blocks();
    const active = await list({ kind: "run", activeOnly: true });
    assert.deepEqual(ids(active), []);
    const idle = await blocks();
    const read = { newest, searched, idle };
    assert(
      newest < 11 * 14 && searched < 300 * 6 && idle < 20,
      `Blocks read: ${JSON.stringify(read)}`,
    );
  } finally {
    await pool.end();
    await db.close();
  }
});
