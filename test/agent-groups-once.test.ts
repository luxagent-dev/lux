// Failures: a page of agents grouped by status works out every agent's group
// twice, once for the page and once for the group sizes; each saved run is
// unpacked again for every field its result needs; group sizes cover only the
// page, ignore the filters, or are lost on a later, newer or empty page; the
// order changes; another account's agents count.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { workspaceHistory } from "../src/workspace-history.ts";

test(
  "grouped agents are sorted into groups once per page",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const save = async (
      kind: string,
      data: Record<string, unknown>,
      recordOwner = owner,
    ) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [recordOwner, kind, id, { id, ...data }],
      );
      return id;
    };
    // As large as real runs, which Postgres stores out of line.
    const report = randomBytes(6000).toString("base64");
    let minute = 0;
    const agent = async (
      name: string,
      state?: string,
      { data = {}, bug = false, recordOwner = owner } = {},
    ) => {
      const createdAt = new Date(1.76e12 - minute++ * 60000).toISOString();
      const agentId = await save(
        "agent",
        { name, createdAt, projectId, ...data },
        recordOwner,
      );
      if (!state) return;
      const run = { agentId, createdAt, report, snapshot: { agent: { name } } };
      await save("run", { ...run, state: "completed" }, recordOwner);
      const runId = await save("run", { ...run, state }, recordOwner);
      if (bug)
        await save("finding", { runId, status: "confirmed" }, recordOwner);
    };
    const projectId = await save("project", { name: "Shop" });
    const statements: [string, unknown[] | undefined][] = [];
    const query = store.query.bind(store);
    store.query = async (...args: Parameters<typeof query>) => {
      statements.push(args as [string, unknown[] | undefined]);
      return query(...args);
    };
    const page = async (input: Record<string, unknown> = {}) => {
      const result = await workspaceHistory(store, {
        kind: "agent",
        agentGroup: "status",
        pageSize: 2,
        ...input,
      });
      return {
        ...result,
        names: result.items.map((item) => item.name),
      };
    };
    try {
      await agent("Passing one", "completed");
      await agent("Never ran");
      await agent("Failed", "failed");
      await agent("Bug", "completed", { bug: true });
      await agent("Running", "running");
      await agent("Passing two", "completed");
      await agent("Archived", "completed", { data: { archivedAt: "2026" } });
      await agent("Other account", "failed", {
        recordOwner: `clerk:user_${randomUUID()}`,
      });
      const counts = {
        findings: 1,
        unfinished: 1,
        active: 1,
        passing: 2,
        none: 1,
      };
      const active = { agentStatus: "active" };
      const first = await page(active);
      assert.deepEqual(first.names, ["Bug", "Failed"]);
      assert.deepEqual(first.groupCounts, counts);
      const second = await page({ ...active, cursor: first.nextCursor });
      assert.deepEqual(second.names, ["Running", "Passing one"]);
      assert.deepEqual(second.groupCounts, counts);
      const last = await page({ ...active, cursor: second.nextCursor });
      assert.deepEqual(last.names, ["Passing two", "Never ran"]);
      const back = await page({ ...active, cursor: last.previousCursor });
      assert.deepEqual(back.names, second.names);
      assert.deepEqual(back.groupCounts, counts);
      const search = await page({ search: "passing" });
      assert.deepEqual(search.names, ["Passing one", "Passing two"]);
      assert.deepEqual(search.groupCounts, { passing: 2 });
      const none = await page({ search: "missing" });
      assert.deepEqual([none.names, none.groupCounts], [[], {}]);

      // The agents after a cursor can be archived before the next page opens.
      await pool.query(
        "UPDATE lux_records SET data=data||'{\"archivedAt\":\"2026\"}' WHERE owner=$1 AND kind='agent' AND data->>'name' IN ('Passing two','Never ran')",
        [owner],
      );
      const empty = await page({ ...active, cursor: second.nextCursor });
      assert.deepEqual(empty.names, []);
      assert.deepEqual(empty.groupCounts, {
        findings: 1,
        unfinished: 1,
        active: 1,
        passing: 1,
      });

      for (let index = 0; index < 60; index++)
        await agent(`Many ${index}`, "completed");
      await pool.query("ANALYZE lux_records");
      statements.length = 0;
      await page();
      const grouping = statements.filter(([sql]) => sql.includes("listGroup"));
      assert.equal(
        grouping.length,
        1,
        `${grouping.length} statements work out the groups`,
      );
      let blocks = 0;
      for (const [sql, values] of grouping) {
        const { rows } = await pool.query(
          "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql,
          values,
        );
        const plan = rows[0]["QUERY PLAN"][0].Plan;
        blocks += plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
      }
      assert(blocks < 67 * 25, `Grouping 67 agents reads ${blocks} blocks`);
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
