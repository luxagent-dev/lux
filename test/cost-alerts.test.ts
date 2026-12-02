import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import { PostgresStore } from "../src/postgres.ts";
import { runSourceCosts } from "../src/costs.ts";
import {
  checkCostAlerts,
  costAlertSettings,
  monthlyCost,
  setCostAlert,
} from "../src/cost-alerts.ts";

test(
  "monthly cost alerts are owned and sent once per month",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url });
    const schema = `alerts_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({ connectionString: isolated.href });
    const store = new PostgresStore("clerk:user_alert_owner", pool);
    const other = new PostgresStore("clerk:user_other", pool);
    try {
      for (const file of (
        await readdir(new URL("../migrations/", import.meta.url))
      )
        .filter((name) => name.endsWith(".sql"))
        .sort())
        await pool.query(
          await readFile(
            new URL(`../migrations/${file}`, import.meta.url),
            "utf8",
          ),
        );
      assert.equal((await costAlertSettings(other)).thresholdCents, null);
      await setCostAlert(store, { thresholdCents: 1 });
      const webhook = randomUUID();
      await store.query(
        "INSERT INTO lux_webhooks(id,owner,kind,target_box) VALUES($1,$2,'automation','test')",
        [webhook, store.owner],
      );
      const run = randomUUID();
      const oldRun = randomUUID();
      const monthStart = new Date();
      monthStart.setUTCDate(1);
      monthStart.setUTCHours(0, 0, 0, 0);
      await store.query(
        `INSERT INTO lux_records(owner,kind,id,data) VALUES
         ($1,'run',$2,$4),($1,'run',$3,$5)`,
        [
          store.owner,
          run,
          oldRun,
          { createdAt: new Date(monthStart.getTime() + 1000).toISOString() },
          { createdAt: new Date(monthStart.getTime() - 1000).toISOString() },
        ],
      );
      await store.query(
        `INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,model,state,estimated_usd_micros,updated_at)
       VALUES($1,$3,'old','__session__','explore','test','estimated',100000,now()-interval '1 month'),
       ($1,$2,'current','__session__','explore','test','estimated',8000,now())`,
        [store.owner, run, oldRun],
      );
      await store.query(
        `INSERT INTO lux_reservations(attempt_id,run_id,owner,month,reserved_minutes,
          machine_started_at,machine_stopped_at,worker_nanos_per_second,worker_estimated_usd_micros)
         VALUES($1,$2,$3,$4,1,$5,$6,3000000,3000)`,
        [
          randomUUID(),
          run,
          store.owner,
          monthStart,
          new Date(monthStart.getTime() - 1000),
          new Date(monthStart.getTime() + 1000),
        ],
      );
      assert.equal((await monthlyCost(store)).modelEstimatedMicros, 8000);
      assert.equal((await monthlyCost(store)).workerEstimatedMicros, 3000);
      // Reuse failures: totals lose markup or session/turn deduplication, an
      // old run enters this month, or supplied source totals trigger another read.
      const bySource = await runSourceCosts(store);
      const query = PostgresStore.prototype.query;
      let modelReads = 0;
      let workerReads = 0;
      const tracking = t.mock.method(
        PostgresStore.prototype,
        "query",
        function (this: PostgresStore, sql: string, values: unknown[] = []) {
          if (sql.includes("FROM lux_model_usage")) modelReads++;
          if (sql.includes("FROM lux_reservations")) workerReads++;
          return query.call(this, sql, values);
        },
      );
      try {
        assert.equal(
          (await monthlyCost(store, bySource)).modelEstimatedMicros,
          8000,
        );
        assert.equal(modelReads, 0);
        assert.equal(
          (await monthlyCost(store, bySource)).workerEstimatedMicros,
          3000,
        );
        assert.equal(
          workerReads,
          0,
          "Supplied source totals already include worker estimates",
        );
      } finally {
        tracking.mock.restore();
      }
      // Provider totals must remain unmarked while source charges retain markup.
      await store.query(
        "UPDATE lux_records SET data=data || $3::jsonb WHERE owner=$1 AND id=$2",
        [store.owner, run, { billing: { usageVersion: 1, markupPercent: 50 } }],
      );
      const marked = await runSourceCosts(store);
      assert.equal(marked.sources[0]!.workerEstimatedMicros, 4500);
      assert.equal(
        (await monthlyCost(store, marked)).workerEstimatedMicros,
        3000,
      );
      await store.query(
        "UPDATE lux_records SET data=data-'billing' WHERE owner=$1 AND id=$2",
        [store.owner, run],
      );
      await store.query(
        "UPDATE lux_model_usage SET updated_at=now() WHERE owner=$1 AND run_id=$2",
        [store.owner, oldRun],
      );
      assert.equal((await monthlyCost(store)).modelEstimatedMicros, 8000);
      assert.equal((await monthlyCost(other)).modelEstimatedMicros, 0);
      await checkCostAlerts(10, pool, Date.now() - 1);
      assert.equal(
        (await store.query("SELECT 1 FROM lux_webhook_deliveries")).rowCount,
        0,
      );
      await checkCostAlerts(10, pool);
      await checkCostAlerts(10, pool);
      const deliveries = () =>
        store.query(
          "SELECT event_type,event_payload FROM lux_webhook_deliveries WHERE owner=$1",
          [store.owner],
        );
      assert.equal((await deliveries()).rows.length, 1);
      assert.equal((await deliveries()).rows[0].event_type, "cost.threshold");
      assert.equal(
        (await deliveries()).rows[0].event_payload.cost.estimatedMicros,
        11000,
      );
      // An alerted account stays dormant until next month, even after its
      // polling interval expires; changing settings cannot send a second alert.
      await store.query(
        "UPDATE lux_cost_alerts SET checked_at=now()-interval '1 hour' WHERE owner=$1",
        [store.owner],
      );
      const repeated = t.mock.method(
        PostgresStore.prototype,
        "query",
        function (this: PostgresStore, sql: string, values: unknown[] = []) {
          if (sql.includes("FROM lux_model_usage"))
            throw new Error("An already-alerted account recalculated usage");
          return query.call(this, sql, values);
        },
      );
      try {
        await checkCostAlerts(10, pool);
        assert.equal(
          repeated.mock.calls.filter((call) =>
            String(call.arguments[0]).includes("FROM lux_model_usage"),
          ).length,
          0,
        );
      } finally {
        repeated.mock.restore();
      }
      await setCostAlert(store, { thresholdCents: null });
      await setCostAlert(store, { thresholdCents: 1 });
      await checkCostAlerts(10, pool);
      assert.equal((await deliveries()).rows.length, 1);
      assert.equal(
        (await costAlertSettings(store)).alertedMonth,
        `${new Date().toISOString().slice(0, 7)}-01`,
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
