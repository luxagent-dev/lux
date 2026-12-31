// Failures: an account whose costs are slow to add up holds up the alerts of
// every other account; an alert is sent twice or for the wrong account; a check
// starts after its time is up; one failure stops the other accounts.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { checkCostAlerts } from "../src/cost-alerts.ts";
import { checkProjectCostAlerts } from "../src/project-allowances.ts";
import { pageFixture, person } from "./page-fixture.ts";

test("one slow account does not hold up other cost alerts", async (t) => {
  const f = await pageFixture();
  t.mock.method(console, "error", () => {});
  const project = randomUUID();
  const seed = async (count: number, cents: number) => {
    const owners = Array.from({ length: count }, person);
    for (const owner of owners) {
      const run = await f.save(
        "run",
        {
          state: "completed",
          snapshot: { project: { id: project, name: "Shop" }, agent: {} },
        },
        owner,
      );
      await f.save("project", { name: "Shop" }, owner);
      await f.pool.query(
        "INSERT INTO lux_webhooks(id,owner,kind,target_box) VALUES($1,$2,'automation','test')",
        [randomUUID(), owner],
      );
      await f.pool.query(
        `INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,model,state,estimated_usd_micros)
         VALUES($1,$2,'s','__session__','explore','test','estimated',50000)`,
        [owner, run],
      );
      await f.pool.query(
        "INSERT INTO lux_cost_alerts(owner,threshold_cents) VALUES($1,$2)",
        [owner, cents],
      );
      await f.pool.query(
        "INSERT INTO lux_project_limits(owner,project_id,threshold_cents) VALUES($1,$2,$3)",
        [owner, project, cents],
      );
    }
    return owners;
  };
  const checked = async (table: string) =>
    (
      await f.pool.query(
        `SELECT owner,alerted_month IS NOT NULL AS alerted FROM ${table} WHERE checked_at IS NOT NULL`,
      )
    ).rows;
  const alerts = async () =>
    (
      await f.pool.query(
        "SELECT owner,count(*)::int AS n FROM lux_webhook_deliveries GROUP BY owner",
      )
    ).rows;
  try {
    const owners = await seed(3, 1);
    for (const [table, check] of [
      ["lux_cost_alerts", () => checkCostAlerts(3)],
      ["lux_project_limits", () => checkProjectCostAlerts(3)],
    ] as const) {
      await f.pool.query("DELETE FROM lux_webhook_deliveries");
      // Another connection keeps the first account waiting.
      const first = (
        await f.pool.query(
          `SELECT owner FROM ${table} ORDER BY checked_at NULLS FIRST${table === "lux_project_limits" ? ",owner" : ""} LIMIT 1`,
        )
      ).rows[0].owner;
      const busy = await f.db.pool.connect();
      await busy.query("BEGIN");
      await busy.query(`SELECT 1 FROM ${table} WHERE owner=$1 FOR UPDATE`, [
        first,
      ]);
      const done = check();
      for (let i = 0; i < 40 && (await checked(table)).length < 2; i++)
        await new Promise((next) => setTimeout(next, 50));
      const early = await checked(table);
      await busy.query("ROLLBACK");
      busy.release();
      await done;
      assert.equal(early.length, 2, table);
      assert(!early.some((row) => row.owner === first));
      const all = await checked(table);
      assert.equal(all.length, 3);
      assert(all.every((row) => row.alerted));
      assert.deepEqual(
        (await alerts()).toSorted((a, b) => a.owner.localeCompare(b.owner)),
        owners.toSorted().map((owner) => ({ owner, n: 1 })),
      );
      await Promise.all([check(), check()]);
      assert((await alerts()).every((row) => row.n === 1));
    }

    // Nothing starts once the time is up.
    await f.pool.query("DELETE FROM lux_cost_alerts");
    await f.pool.query("DELETE FROM lux_project_limits");
    await seed(2, 100000);
    await checkCostAlerts(3, f.pool, Date.now() - 1);
    await checkProjectCostAlerts(3, Date.now() - 1);
    assert.equal((await checked("lux_cost_alerts")).length, 0);
    assert.equal((await checked("lux_project_limits")).length, 0);
    await checkCostAlerts(3);
    await checkProjectCostAlerts(3);
    assert.deepEqual(
      (await checked("lux_cost_alerts")).map((row) => row.alerted),
      [false, false],
    );
    assert.equal((await checked("lux_project_limits")).length, 2);
  } finally {
    await f.close();
  }
});
