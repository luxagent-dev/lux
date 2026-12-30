// Failures: a larger export repeats the list's queries for every hundred
// findings; it loses, repeats or reorders a finding where one read ends and the
// next begins; it ignores a filter or includes another customer's findings; a
// column changes; too many findings are loaded before the export is refused; the
// server's variables are searched for secrets again for every text; a secret is
// exported, or one that was set after an earlier export.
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
    // Counts how often the server's variables are listed to find its secrets.
    const environment = process.env;
    let scans = 0;
    process.env = new Proxy(environment, {
      ownKeys(target) {
        scans++;
        return Reflect.ownKeys(target);
      },
    });
    const account = async (count: number) => {
      const userId = `user_${randomUUID()}`;
      const store = new PostgresStore(`clerk:${userId}`, pool);
      const projectId = randomUUID();
      const save = (kind: string, rows: Record<string, unknown>[]) =>
        pool.query(
          `INSERT INTO lux_records(owner,kind,id,data)
           SELECT $1,$2,(item->>'id')::uuid,item
           FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS items(item,position) ORDER BY position`,
          [store.owner, kind, JSON.stringify(rows)],
        );
      await save("project", [
        { id: projectId, name: "Shop", origin: "https://shop.test" },
      ]);
      const findings = Array.from({ length: count }, (_, index) => ({
        id: randomUUID(),
        runId: randomUUID(),
        projectId,
        title: `Bug ${index}`,
        severity: index % 2 ? "high" : "low",
        status: "confirmed",
        surface: "https://shop.test/checkout",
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
        const before = scans;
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
          return { header, lines, statements, rows, scans: scans - before };
        } catch (error) {
          return { error: error as Error, lines: [], statements, rows };
        } finally {
          store.query = read;
        }
      };
      return { findings, run };
    };
    try {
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

      assert.equal(
        all.scans,
        some.scans,
        `150 findings search the variables ${some.scans} times; 1,001 search them ${all.scans} times`,
      );

      const secret = "export-secret-7391";
      const leaky = await account(3);
      await pool.query(
        `UPDATE lux_records SET data=data||jsonb_build_object('actual',$2::text,
           'surface','https://shop.test/'||$2,'note','Bearer abc','notABugReason',$2)
         WHERE id=ANY($1::uuid[])`,
        [leaky.findings.map(({ id }) => id), `The page shows ${secret}`],
      );
      assert.match((await leaky.run()).lines.join(), new RegExp(secret));
      process.env.EXPORT_TEST_TOKEN = secret;
      const clean = (await leaky.run()).lines;
      assert.equal(clean.length, 3);
      for (const line of clean) {
        assert(!line.includes(secret), line);
        assert.match(line, /"The page shows \[redacted\]"/);
        assert.match(line, /"Bearer \[redacted\]"/);
      }

      const refused = await (await account(5001)).run();
      assert.match(refused.error!.message, /at most 5,000 findings/);
      assert(refused.rows < 1000, `Read ${refused.rows} rows before refusing`);
      const most = await (await account(5000)).run();
      assert.equal(new Set(most.lines).size, 5000);
    } finally {
      delete environment.EXPORT_TEST_TOKEN;
      process.env = environment;
      await pool.end();
      await db.close();
    }
  },
);
