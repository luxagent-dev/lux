// Failures: opening one finding or its report reads every finding
// of its project to find its duplicates; it loads the full report of a hundred others to list their
// titles, or whole runs to learn what a fix check found; a duplicate, or a
// finding of another project or account, is missed or added; the list is in the
// wrong order, too long, or leaves out a field or the open finding; a fixed
// finding shows as open.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI } from "../src/hosted-api.ts";

type Page = {
  finding: {
    id: string;
    resolution?: string;
    occurrenceCount?: number;
    projectName: string;
  };
  groupingFindings: Record<string, unknown>[];
};

test(
  "opening a finding reads that finding, not its project's",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.APP_ORIGIN = "https://lux.test";
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const project = randomUUID();
    let minute = 0;
    const row = (kind: string, data: Record<string, unknown>) => ({
      kind,
      id: randomUUID(),
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute++)).toISOString(),
      ...data,
    });
    const finding = (data: Record<string, unknown> = {}) =>
      row("finding", {
        projectId: project,
        runId: randomUUID(),
        title: `Bug ${minute}`,
        severity: "high",
        status: "confirmed",
        surface: "/checkout",
        expected: "It works",
        actual: randomBytes(700).toString("base64"),
        basis: "The page",
        steps: "Open it",
        evidenceIds: [],
        ...data,
      }) as Record<string, unknown> & { id: string };
    const save = async (rows: Record<string, unknown>[], account = owner) => {
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,item->>'kind',(item->>'id')::uuid,item-'kind'
         FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS items(item,position) ORDER BY position`,
        [account, JSON.stringify(rows)],
      );
    };
    const statements: [string, unknown[] | undefined][] = [];
    let bytes = 0;
    const query = pool.query.bind(pool);
    t.mock.method(pool, "query", async (sql: string, values?: unknown[]) => {
      const result = await query(sql, values);
      if (/^\s*(WITH|SELECT)/.test(sql)) statements.push([sql, values]);
      bytes += JSON.stringify(result.rows).length;
      return result;
    });
    const open = async (id: string, part = "queue") => {
      statements.length = 0;
      bytes = 0;
      const response = await hostedAPI(
        new Request(`https://lux.test/api/findings/${id}/${part}`),
        owner,
        undefined,
        store,
      );
      assert.equal(response.status, 200);
      return (await response.json()) as Page;
    };
    // Statements that read more than the newest findings of the project.
    const wide = async () => {
      const found: string[] = [];
      for (const [sql, values] of statements.slice()) {
        const { rows } = await query(
          "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql,
          values,
        );
        const plan = rows[0]["QUERY PLAN"][0].Plan;
        if (plan["Shared Hit Blocks"] + plan["Shared Read Blocks"] > 200)
          found.push(sql);
      }
      return found;
    };
    try {
      const original = finding();
      const others = Array.from({ length: 1500 }, () => finding());
      const suspected = finding({ status: "suspected" });
      const elsewhere = finding({
        projectId: randomUUID(),
        status: "duplicate",
        duplicateOf: original.id,
      });
      const duplicate = finding({
        status: "duplicate",
        duplicateOf: original.id,
        duplicateReason: "Same button",
        regressionOf: others[0]!.id,
        observedAt: "2026-02-01T00:00:00.000Z",
      });
      const latest = finding();
      await save([
        row("project", { id: project, name: "Shop" }),
        original,
        ...others,
        suspected,
        elsewhere,
        duplicate,
        latest,
        row("run", {
          state: "completed",
          fixCheck: { findingId: duplicate.id },
          fixResult: {
            status: "fixed",
            observedAt: "2026-06-01T00:00:00.000Z",
          },
          snapshot: { task: randomBytes(30000).toString("base64") },
        }),
      ]);
      await save(
        [finding({ status: "duplicate", duplicateOf: original.id })],
        `clerk:user_${randomUUID()}`,
      );
      await query("ANALYZE lux_records");

      const listed = (item: Record<string, unknown>) =>
        Object.fromEntries(
          [
            "id",
            "projectId",
            "status",
            "title",
            "surface",
            "createdAt",
            "observedAt",
            "duplicateOf",
            "regressionOf",
            "duplicateReason",
          ].flatMap((key) => (key in item ? [[key, item[key]]] : [])),
        );
      const newest = [latest, duplicate, ...others.toReversed()].slice(0, 100);
      const page = await open(original.id);
      assert(bytes < 60_000, `Read ${bytes} bytes`);
      assert.deepEqual(await wide(), []);
      assert.equal(page.finding.id, original.id);
      assert.equal(page.finding.projectName, "Shop");
      assert.equal(page.finding.resolution, "fixed");
      assert.equal(page.finding.occurrenceCount, 2);
      assert.deepEqual(page.groupingFindings, newest.map(listed));

      // Its report and other actions look up the same group.
      await open(original.id, "report");
      assert.deepEqual(await wide(), []);
      const history = await store.findingHistory(project, [original.id]);
      assert.deepEqual(
        history.findings.map(({ id }) => id),
        [duplicate.id, original.id],
      );
      assert.equal(history.runs.length, 1);

      // A duplicate shares its original's result.
      assert.equal((await open(duplicate.id)).finding.resolution, "fixed");
      assert.notEqual((await open(latest.id)).finding.resolution, "fixed");
      // The copy in another project is not part of this finding's group.
      const apart = await open(elsewhere.id);
      assert.deepEqual(apart.groupingFindings, [listed(elsewhere)]);
      const maybe = await open(suspected.id);
      assert.equal(maybe.finding.id, suspected.id);
      assert.deepEqual(maybe.groupingFindings, newest.map(listed));
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
