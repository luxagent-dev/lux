// Failures: starting a run adds up every run its project ever had to find what
// it spent this month; a cost limit counts another month, project or account; a
// run that started last month and still goes on is not counted as active, or its
// cost counts for this month; a settled run counts with its limit and not its
// real cost; a limit lets one run too many or too few start.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import {
  requireProjectAllowance,
  workspaceProjectUsage,
} from "../src/project-allowances.ts";

type Plan = {
  "Relation Name"?: string;
  "Actual Rows": number;
  "Rows Removed by Filter"?: number;
  "Actual Loops": number;
  Plans?: Plan[];
};
const nodes = (plan: Plan): Plan[] => [
  plan,
  ...(plan.Plans || []).flatMap(nodes),
];

test(
  "a project's spending limit reads only this month's runs",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const project = randomUUID();
    const other = randomUUID();
    const addRuns = async (
      count: number,
      {
        to = owner,
        projectId = project,
        monthsAgo = 0,
        reserved = 100,
        charged = null as number | null,
      } = {},
    ) => {
      await pool.query(
        `WITH runs AS MATERIALIZED (SELECT gen_random_uuid() AS id FROM generate_series(1,$1::int)),
         saved AS (INSERT INTO lux_run_attribution(owner,run_id,project_id,project_name,facts)
           SELECT $2,id,$3,'Shop',jsonb_build_object('id',id,'createdAt',to_char(now()-make_interval(months=>$4::int),'YYYY-MM-DD"T"HH24:MI:SS"Z"')) FROM runs)
         INSERT INTO lux_reservations(attempt_id,run_id,owner,month,reserved_minutes,reserved_cents,charged_minutes,charged_cents,settled_at)
         SELECT gen_random_uuid(),id,$2,(date_trunc('month',now() AT TIME ZONE 'UTC')-make_interval(months=>$4::int))::date,10,$5,
           CASE WHEN $6::int IS NOT NULL THEN 1 END,$6::int,CASE WHEN $6::int IS NOT NULL THEN now() END FROM runs`,
        [count, to, projectId, monthsAgo, reserved, charged],
      );
    };
    const limit = (monthlyCents: number | null, concurrent: number | null) =>
      pool.query(
        `INSERT INTO lux_project_limits(owner,project_id,monthly_cents,concurrent_runs) VALUES($1,$2,$3,$4)
         ON CONFLICT(owner,project_id) DO UPDATE SET monthly_cents=$3,concurrent_runs=$4`,
        [owner, project, monthlyCents, concurrent],
      );
    try {
      for (let monthsAgo = 1; monthsAgo <= 10; monthsAgo++)
        await addRuns(500, { monthsAgo, charged: 50 });
      await addRuns(20, { charged: 30 });
      await addRuns(2, { reserved: 100 });
      // Started last month and still going.
      await addRuns(1, { monthsAgo: 1, reserved: 900 });
      await addRuns(5, { projectId: other, charged: 7000 });
      await addRuns(5, { to: `clerk:user_${randomUUID()}`, charged: 7000 });
      await pool.query("ANALYZE lux_reservations");
      await pool.query("ANALYZE lux_run_attribution");

      const read: [string, unknown[] | undefined][] = [];
      const query = pool.query.bind(pool);
      t.mock.method(pool, "query", (sql: string, values?: unknown[]) => {
        if (/FROM lux_reservations r JOIN/.test(sql)) read.push([sql, values]);
        return query(sql, values);
      });

      // Spent: 20 × 30 settled and 2 × 100 reserved.
      await limit(1000, null);
      await requireProjectAllowance(store, project, 200);
      await assert.rejects(requireProjectAllowance(store, project, 201), {
        status: 409,
      });
      await limit(null, 4);
      await requireProjectAllowance(store, project, 1);
      await limit(null, 3);
      await assert.rejects(requireProjectAllowance(store, project, 1), {
        message: /concurrent run limit/,
      });
      const usage = (await workspaceProjectUsage(store)).projects.find(
        (item) => item.projectId === project,
      )!;
      assert.equal(usage.usedCents, 600);
      assert.equal(usage.reservedCents, 200);
      assert.equal(usage.activeRuns, 3);

      assert.equal(read.length, 5);
      for (const [sql, values] of read) {
        const { rows } = await query(
          "EXPLAIN (ANALYZE, FORMAT JSON) " + sql,
          values,
        );
        const reservations = nodes(rows[0]["QUERY PLAN"][0].Plan).filter(
          (node) => node["Relation Name"] === "lux_reservations",
        );
        const count = reservations.reduce(
          (sum, node) =>
            sum +
            node["Actual Loops"] *
              (node["Actual Rows"] + (node["Rows Removed by Filter"] || 0)),
          0,
        );
        assert(count > 0 && count < 100, `Read ${count} reservations`);
      }
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
