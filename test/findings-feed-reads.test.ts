// Failures: the Fixes feed looks up checks and repeats again for each bug, or
// filters the list once for the count and again for the page; a bug's result
// comes from an unfinished, uncertain or older check, from another workspace,
// or not from its repeats; a bug seen again after its check counts as fixed; the
// total, the selection or the order change with the page.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { listFindingQueue } from "../src/finding-queue.ts";

test(
  "the Fixes feed reads each bug and check once",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    const other = `clerk:user_${randomUUID()}`;
    const day = (count: number) =>
      new Date(Date.UTC(2026, 0, 1 + count)).toISOString();
    const save = (kind: string, rows: object[], owner = store.owner) =>
      pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) SELECT $1,$2,(r->>'id')::uuid,r FROM jsonb_array_elements($3::jsonb) r",
        [owner, kind, JSON.stringify(rows)],
      );
    const projectId = randomUUID();
    const runId = randomUUID();
    const bug = (title: string, data: object = {}) => ({
      id: randomUUID(),
      runId,
      projectId,
      title,
      createdAt: day(1),
      status: "confirmed",
      severity: "medium",
      evidenceIds: [randomUUID()],
      impact: "Customers cannot pay.",
      suggestedFix: "Repair checkout.",
      ...data,
    });
    const check = (findingId: string, at: number, data: object = {}) => ({
      id: randomUUID(),
      createdAt: day(at),
      state: "completed",
      fixCheck: { findingId },
      fixResult: { status: "fixed", observedAt: day(at) },
      ...data,
    });
    const failed = (at: number) => ({
      fixResult: { status: "still_failing", observedAt: day(at) },
    });
    const list = async (raw: object) => {
      const { items, total } = await listFindingQueue(store, raw);
      assert.equal(total, items.length);
      return items.map(({ title }) => title).toSorted();
    };

    try {
      const bugs = {
        open: bug("open"),
        fixed: bug("fixed"),
        native: bug("native", { status: "suspected" }),
        failing: bug("failing"),
        newer: bug("newer"),
        again: bug("again"),
        repeat: bug("repeat"),
        unfinished: bug("unfinished"),
        uncertain: bug("uncertain"),
        stale: bug("stale", { resolution: "fixed" }),
        stored: bug("stored", { status: "unresolved", resolution: "fixed" }),
        elsewhere: bug("elsewhere"),
      };
      const seen = (original: { id: string }, at: number) =>
        bug("repeat of another", {
          status: "duplicate",
          duplicateOf: original.id,
          createdAt: day(at),
        });
      const repeat = seen(bugs.repeat, 2);
      await save("finding", [
        ...Object.values(bugs),
        seen(bugs.again, 9),
        repeat,
      ]);
      await save("run", [
        check(bugs.fixed.id, 5),
        check(bugs.native.id, 5, {
          fixCheck: undefined,
          nativeCheck: { findingId: bugs.native.id },
        }),
        check(bugs.failing.id, 5),
        check(bugs.failing.id, 6, failed(6)),
        check(bugs.newer.id, 5, failed(5)),
        check(bugs.newer.id, 6),
        check(bugs.again.id, 5),
        check(repeat.id, 5),
        check(bugs.unfinished.id, 5, { state: "running" }),
        check(bugs.uncertain.id, 5, { uncertainWrite: true }),
      ]);
      await save("run", [check(bugs.elsewhere.id, 5)], other);

      const open = [
        "again",
        "elsewhere",
        "failing",
        "open",
        "stale",
        "uncertain",
        "unfinished",
      ];
      const fixed = ["fixed", "native", "newer", "repeat"];
      assert.deepEqual(await list({ actionableOnly: true }), open);
      assert.deepEqual(
        await list({ actionableOnly: true, feedStatus: "needs_review" }),
        open,
      );
      assert.deepEqual(await list({ feedStatus: "reviewed" }), [
        ...fixed,
        "stored",
      ]);
      assert.deepEqual(
        await list({ actionableOnly: true, feedStatus: "reviewed" }),
        fixed,
      );

      // Every page agrees on the total, the order and what is selected.
      const all = await listFindingQueue(store, { sort: "newest" });
      const ids = all.items.map(({ id }) => id);
      const selectedIds = [ids[0]!, ids.at(-1)!, randomUUID()];
      const paged = [];
      for (let page = 1; page <= 4; page++) {
        const part = await listFindingQueue(store, {
          sort: "newest",
          page,
          pageSize: 5,
          selectedIds,
        });
        assert.equal(part.total, 12);
        assert.deepEqual(
          part.matchingSelectedIds?.toSorted(),
          selectedIds.slice(0, 2).toSorted(),
        );
        paged.push(...part.items.map(({ id }) => id));
      }
      assert.deepEqual(paged, ids);

      // As many bugs as a busy workspace, each with a check and a long run.
      const many = Array.from({ length: 400 }, (_, index) =>
        bug(`bug ${index}`),
      );
      await save("finding", many);
      await save(
        "run",
        many.map(({ id }) =>
          check(id, 5, {
            ...failed(5),
            report: randomBytes(3000).toString("base64"),
          }),
        ),
      );
      await pool.query("ANALYZE lux_records");
      const blocks = async (raw: object) => {
        const statements: [string, unknown[] | undefined][] = [];
        const query = store.query.bind(store);
        store.query = async (...args: Parameters<typeof query>) => {
          statements.push(args as [string, unknown[] | undefined]);
          return query(...args);
        };
        try {
          assert.ok((await listFindingQueue(store, raw)).total >= 400);
        } finally {
          store.query = query;
        }
        let total = 0;
        for (const [sql, values] of statements) {
          if (!sql.includes("lux_records")) continue;
          const { rows } = await pool.query(
            "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql,
            values,
          );
          const plan = rows[0]["QUERY PLAN"][0].Plan;
          total += plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
        }
        return total;
      };
      const plain = await blocks({ pageSize: 5 });
      const feed = await blocks({ pageSize: 5, actionableOnly: true });
      assert.ok(
        feed < plain + 6000,
        `The list reads ${plain} blocks; the Fixes feed reads ${feed}`,
      );
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
