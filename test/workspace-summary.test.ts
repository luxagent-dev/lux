// Failures: the last 30 days read every run, or compare every run and bug,
// again for each day shown; the
// checks and duplicates behind the bugs are looked up again for each bug; a run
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
  "Actual Loops": number;
  "CTE Name"?: string;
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
    const check = (finding: Finding, hours: number, extra: object = {}) =>
      run(at(hours + 1), {
        fixCheck: { findingId: finding.id },
        fixResult: { status: "fixed", observedAt: at(hours) },
        ...extra,
      });
    const repeat = (finding: Finding, hours: number) =>
      bug(at(hours), { status: "duplicate", duplicateOf: finding.id });
    const [again, viaRepeat, later, uncertain, unfinished] = findings.slice(10);
    const copy = repeat(viaRepeat!, 90);
    findings.push(
      repeat(again!, 20),
      copy,
      bug(at(70), { status: "rejected" }),
      bug(at(60), { status: "suspected" }),
    );
    runs.push(
      // Seen again after its check, so it is open.
      check(again!, 30),
      // The check of a repeat fixes the first report.
      check(copy, 40),
      // The latest check decides.
      check(later!, 80),
      check(later!, 45, {
        fixResult: { status: "failed", observedAt: at(45) },
      }),
      check(uncertain!, 35, { uncertainWrite: true }),
      check(unfinished!, 33, { state: "running" }),
      // This check's finding was deleted.
      check(bug(at(5)), 4),
    );
    findings.push(
      // Closed or checked before it was saved, and saved just before the clock
      // of this machine.
      bug(at(30), { queueState: closed[0], updatedAt: at(200) }),
      bug(at(-30)),
    );
    await save("run", [...runs, run(at(-30))]);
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
    const reads = nodes(plan).filter(
      (node) => node["Relation Name"] === "lux_records",
    );
    assert.deepEqual(
      reads.map((node) => node["Actual Loops"]),
      [1, 1],
      "The findings and runs were not each read once.",
    );
    // Rows of saved results that were read again for each day.
    assert.deepEqual(
      nodes(plan)
        .filter((node) => node["Actual Loops"] >= 30)
        .map((node) => node["CTE Name"])
        .filter((name) => ["bugs", "runs", "started"].includes(name!)),
      [],
      "Bugs or runs were compared with every day.",
    );
  },
);
