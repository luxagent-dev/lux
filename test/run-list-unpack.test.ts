import { historyResult, historyType } from "../src/run-history.ts";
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

test("run titles and outcomes filter before paging in each workspace", async () => {
  const db = await performanceDatabase();
  try {
    const findingId = randomUUID();
    for (const owner of [
      `clerk:user_${randomUUID()}`,
      `workspace:${randomUUID()}`,
    ]) {
      const store = new PostgresStore(owner, db.pool);
      const title = owner.startsWith("clerk")
        ? "Missing receipt"
        : "Broken checkout";
      const save = async (kind: string, id: string, data: object) => {
        await db.pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
          [owner, kind, id, { id, createdAt: "2026-03-01T00:00:00Z", ...data }],
        );
      };
      await save("finding", findingId, { title });
      const fixtures = [
        [{}, "Scan", "No bugs found"],
        [
          { nativeCheck: { findingId }, fixResult: { status: "fixed" } },
          "Verify",
          "Fix verified",
        ],
        [
          { repair: { findingId }, repairResult: { number: 12 } },
          "Fix",
          "PR opened",
        ],
        [
          {
            fixCheck: { findingId },
            fixResult: { status: "fixed" },
            uncertainWrite: true,
          },
          "Verify",
          "Inconclusive",
        ],
        [{ repair: { findingId } }, "Fix", "Inconclusive"],
        [
          { fixCheck: { findingId }, fixResult: { status: "fixed" } },
          "Verify",
          "Fix verified",
        ],
      ] as const;
      const ids = [];
      for (const [fields, type, result] of fixtures) {
        if (ids.length === fixtures.length - 1) {
          // A matching check outside the date range sits between the two pages.
          const outside = randomUUID();
          await save("run", outside, {
            ...fields,
            state: "completed",
            createdAt: "2026-03-02T00:00:00Z",
            snapshot: { agent: { name: "Other agent" } },
          });
        }
        const id = randomUUID();
        ids.push(id);
        await save("run", id, {
          state: "completed",
          snapshot: { agent: { name: "Shop monitor" } },
          ...fields,
        });
        const filters = {
          kind: "run",
          runType: type,
          runResult: result,
          runState: "completed",
          startedFrom: "2026-03-01T00:00:00Z",
          startedBefore: "2026-03-02T00:00:00Z",
          search: type === "Scan" ? "Shop monitor" : title.toUpperCase(),
          pageSize: 1,
        };
        const page = await workspaceHistory(store, filters);
        const row = page.items[0];
        assert.equal(row?.id, id, `${type} by title`);
        assert.equal(row.findingTitle, type === "Scan" ? undefined : title);
        assert.ok(
          row.state === "completed" && typeof row.createdAt === "string",
        );
        const summary = {
          ...row,
          state: row.state,
          createdAt: row.createdAt,
        } as const;
        assert.equal(historyType(summary), type);
        assert.equal(historyResult(summary), result);
        if (ids.length === fixtures.length) {
          assert.ok(page.nextCursor);
          const second = await workspaceHistory(store, {
            ...filters,
            cursor: page.nextCursor,
          });
          assert.deepEqual(
            second.items.map((item) => item.id),
            [ids[1]],
          );
          assert.equal(second.nextCursor, null);
          assert.ok(second.previousCursor);
          const back = await workspaceHistory(store, {
            ...filters,
            cursor: second.previousCursor,
          });
          assert.equal(back.items[0]?.id, id);
        }
      }
      const agents = await workspaceHistory(store, {
        kind: "run",
        search: "Shop monitor",
      });
      assert.deepEqual(
        agents.items.map((item) => item.id),
        ids.reverse(),
      );
    }
  } finally {
    await db.close();
  }
});
