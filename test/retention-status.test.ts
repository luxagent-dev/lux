// Failures: status scans expired evidence twice, multiplies maintenance totals,
// loses the oldest expiry, includes active runs, or returns null for an empty backlog.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database } from "../src/postgres.ts";
import { evidenceMaintenanceStatus } from "../src/evidence-retention.ts";

test(
  "retention status aggregates expired evidence in one traversal",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url.href });
    const schema = "retention_status_" + randomUUID().replaceAll("-", "");
    await admin.query("CREATE SCHEMA " + schema);
    url.searchParams.set("options", "-c search_path=" + schema);
    process.env.DATABASE_URL = url.href;
    const pool = database();
    try {
      await migrate(pool);
      const empty = await evidenceMaintenanceStatus();
      assert.equal(empty.pending, 0);
      assert.equal(empty.oldest_expired_at, null);
      assert.equal(empty.attempted_objects, "0");
      const completedAt = new Date(Date.now() - 90 * 86400000).toISOString();
      const run = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES('status','run',$1,$2)",
        [run, { state: "completed", completedAt }],
      );
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) SELECT 'status','evidence',gen_random_uuid(),jsonb_build_object('runId',$1::text) FROM generate_series(1,7)",
        [run],
      );
      await pool.query(
        "INSERT INTO lux_evidence_maintenance(owner,attempted_objects,deleted_objects,failed_objects) VALUES('status',11,3,8),('other',2,1,1)",
      );
      let statement = "";
      const query = pool.query.bind(pool);
      const spy = t.mock.method(pool, "query", async (sql: string) => {
        statement = sql;
        return query(sql);
      });
      const result = await evidenceMaintenanceStatus();
      spy.mock.restore();
      assert.equal(result.pending, 7);
      assert.equal(
        result.oldest_expired_at,
        new Date(Date.parse(completedAt) + 30 * 86400000).toISOString(),
      );
      assert.equal(result.attempted_objects, "13");
      assert.equal(result.deleted_objects, "4");
      assert.equal(result.failed_objects, "9");
      const plan = (
        await pool.query("EXPLAIN (ANALYZE, FORMAT JSON) " + statement)
      ).rows[0]["QUERY PLAN"][0].Plan;
      const evidenceScans = (node: Record<string, any>): number =>
        Number(
          node["Relation Name"] === "lux_records" &&
            /^e(?:_\d+)?$/.test(String(node.Alias)),
        ) +
        (node.Plans || []).reduce(
          (sum: number, child: Record<string, any>) =>
            sum + evidenceScans(child),
          0,
        );
      assert.equal(
        evidenceScans(plan),
        1,
        "Count and oldest expiry must share one evidence scan",
      );
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/retention-status.json",
        JSON.stringify(
          {
            command:
              "LUX_TEST_DATABASE_URL=<disposable database> node --test test/retention-status.test.ts",
            result,
            evidenceScans: evidenceScans(plan),
            plan,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    }
  },
);
