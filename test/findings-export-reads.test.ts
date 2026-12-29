// Failures: a larger export repeats the list's queries for every hundred
// findings; it loses, repeats or reorders a finding where one read ends and the
// next begins; it ignores a filter or includes another customer's findings; a
// column changes; too many findings are loaded before the export is refused.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { exportFindingQueue } from "../src/finding-export.ts";

test(
  "exporting findings takes the same number of queries at any size",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.APP_ORIGIN = "https://lux.test";
    const pool = database();
    const account = async (count: number) => {
      const userId = `user_${randomUUID()}`;
      const store = new PostgresStore(`clerk:${userId}`, pool);
      const projectId = randomUUID();
      const save = (kind: string, rows: { id: string }[]) =>
        pool.query(
          `INSERT INTO lux_records(owner,kind,id,data)
           SELECT $1,$2,(item->>'id')::uuid,item
           FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS items(item,position) ORDER BY position`,
          [store.owner, kind, JSON.stringify(rows)],
        );
      await save("project", [
        { id: projectId, name: "Shop", origin: "https://shop.test" },
      ] as { id: string }[]);
      const findings = Array.from({ length: count }, (_, index) => ({
        id: randomUUID(),
        runId: randomUUID(),
        projectId,
        title: `Bug ${index}`,
        severity: index % 2 ? "high" : "low",
        status: "confirmed",
        surface: "/checkout",
        expected: "It works",
        actual: "It fails",
        basis: "The page",
        steps: "Open it",
        evidenceIds: [],
        tags: [`tag-${index % 3}`],
        // Every finding is older than the one before it.
        createdAt: new Date(Date.UTC(2026, 0, 1) - index * 60000).toISOString(),
      }));
      await save("finding", findings);
      // What an export sends to Postgres and returns.
      const run = async (query: object = {}) => {
        let statements = 0,
          rows = 0;
        const read = store.query.bind(store);
        store.query = async (...args: Parameters<typeof read>) => {
          statements++;
          const result = await read(...args);
          rows += result.rows.length;
          return result;
        };
        try {
          const response = await exportFindingQueue(
            store,
            { sort: "newest", ...query },
            userId,
          );
          const [header, ...lines] = (await response.text())
            .trimEnd()
            .split("\r\n");
          return { header, lines, statements, rows };
        } catch (error) {
          return { error: error as Error, lines: [], statements, rows };
        } finally {
          store.query = read;
        }
      };
      return { findings, run };
    };
    try {
      await account(20);
      const large = await account(1001);
      for (const count of [0, 1, 99, 100, 101, 200, 201]) {
        const { findings, run } = await account(count);
        const { lines } = await run();
        assert.deepEqual(
          lines.map((line) => line.split(",")[0]),
          findings.map((finding) => `"${finding.id}"`),
          `${count} findings`,
        );
      }
      const all = await large.run();
      assert.match(all.header!, /^Finding ID,Title,Project,Severity,/);
      assert.deepEqual(
        all.lines.map((line) => line.split(",").slice(0, 4).join(",")),
        large.findings.map(
          (finding) =>
            `"${finding.id}","${finding.title}","Shop","${finding.severity}"`,
        ),
      );
      const high = await large.run({ severity: "high", tag: "tag-1" });
      assert.deepEqual(
        high.lines.map((line) => line.split(",")[0]),
        large.findings
          .filter((_, index) => index % 2 && index % 3 === 1)
          .map((finding) => `"${finding.id}"`),
      );

      const some = await (await account(150)).run();
      assert.equal(
        all.statements,
        some.statements,
        `150 findings take ${some.statements} statements; 1,001 take ${all.statements}`,
      );

      const refused = await (await account(5001)).run();
      assert.match(refused.error!.message, /at most 5,000 findings/);
      assert(refused.rows < 1000, `Read ${refused.rows} rows before refusing`);
      const most = await (await account(5000)).run();
      assert.equal(new Set(most.lines).size, 5000);
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
