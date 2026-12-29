// Failures: the last 30 days read every run again for each day shown; the fix
// check behind a bug is looked up more than once for that bug; a run
// lands on the wrong day around midnight or a clock change; a repair, a run
// older than the range or another workspace's run is counted; or the counts
// differ from the ones local and demo workspaces compute in memory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import type { Finding, Run } from "../src/domain.ts";
import { findingResolutions } from "../src/fix-check.ts";
import { getFindingWorkflow } from "../src/finding-queue.ts";
import { PostgresStore } from "../src/postgres.ts";
import { workspaceSummary } from "../src/workspace-summary-store.ts";
import { summarizeWorkspace } from "../src/workspace-summary.ts";

type Plan = {
  "Relation Name"?: string;
  Filter?: string;
  "Actual Loops": number;
  Plans?: Plan[];
};
const nodes = (plan: Plan): Plan[] => [
  plan,
  ...(plan.Plans || []).flatMap(nodes),
];

test(
  "the last 30 days read each run once and count it on its own day",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `summary_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({ connectionString: url.href });
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);

    const owner = `summary-${randomUUID()}`;
    const save = (kind: string, rows: { id: string }[], to = owner) =>
      pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,$2,(row->>'id')::uuid,row FROM jsonb_array_elements($3::jsonb) row`,
        [to, kind, JSON.stringify(rows)],
      );
    const now = Date.now();
    const at = (hours: number) =>
      new Date(now - hours * 3_600_000).toISOString();
    const run = (createdAt: string, extra: object = {}) =>
      ({ id: randomUUID(), createdAt, state: "completed", ...extra }) as Run;
    const bug = (createdAt: string, extra: object = {}) =>
      ({
        id: randomUUID(),
        createdAt,
        status: "confirmed",
        severity: "high",
        ...extra,
      }) as Finding;

    // One every five hours for 40 days, so days start and end at every offset.
    const runs = Array.from({ length: 192 }, (_, index) => run(at(index * 5)));
    const midnight = new Date(now - 3 * 86_400_000);
    midnight.setUTCHours(0, 0, 0, 0);
    runs.push(
      run(midnight.toISOString()),
      run(new Date(midnight.getTime() - 1).toISOString()),
      run(at(30), { repair: { findingId: randomUUID() } }),
    );
    const store = new PostgresStore(owner, pool);
    const closed = (await getFindingWorkflow(store)).states
      .filter((state) => state.category !== "open")
      .map((state) => state.key);
    const findings = Array.from({ length: 45 }, (_, index) =>
      bug(at(index * 20 + 1), index % 4 ? {} : { queueState: closed[0] }),
    );
    runs.push(
      run(at(10), {
        nativeCheck: { findingId: findings[9]!.id },
        fixResult: { status: "fixed", observedAt: at(9) },
      }),
    );
    await save("run", runs);
    await save("finding", findings);
    await save("run", [run(at(2)), run(at(50))], `other-${randomUUID()}`);

    const query = store.query.bind(store);
    let read: [string, unknown[]] | undefined;
    t.mock.method(store, "query", (sql: string, values: unknown[]) => {
      if (sql.includes("generate_series")) read = [sql, values];
      return query(sql, values);
    });
    const resolved = findingResolutions(findings, runs) as Finding[];
    for (const timeZone of [
      "UTC",
      "America/New_York",
      "Asia/Kolkata",
      "Pacific/Kiritimati",
    ])
      assert.deepEqual(
        await workspaceSummary(store, { timeZone }),
        summarizeWorkspace(resolved, runs, closed, timeZone, new Date()),
        timeZone,
      );

    const plan = (
      await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${read![0]}`, read![1])
    ).rows[0]["QUERY PLAN"][0].Plan as Plan;
    // Only the read of the started runs leaves repairs out.
    const runScans = nodes(plan).filter(
      (node) =>
        node["Relation Name"] === "lux_records" &&
        node.Filter?.includes("repair"),
    );
    assert.deepEqual(
      runScans.map((node) => node["Actual Loops"]),
      [1],
      "The runs were read again for each day.",
    );
    // Only the search for a bug's latest fix check looks at this field.
    const checkReads = nodes(plan).filter(
      (node) =>
        node["Relation Name"] === "lux_records" &&
        node.Filter?.includes("uncertainWrite"),
    );
    assert.equal(
      checkReads.length,
      1,
      "A bug's latest fix check was looked up more than once.",
    );
  },
);
