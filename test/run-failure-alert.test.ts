// Real PostgreSQL -> health report -> HTTP failure alert. No external calls.
// Failure modes: Lux cannot finish anyone's runs and the failure alert stays
// silent; one unlucky run raises an alert; a customer's own stop or a limit
// raises one; the alert never clears, or the dispatcher sleeps past the time it
// should clear and repeats an old alert every minute; the alert names no run;
// the minute check reads every run ever created.
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { nextDispatchDue } from "../src/dispatch.ts";
import { reportOperationalHeartbeat } from "../src/monitoring.ts";
import {
  operationalHealth,
  recordReconciliation,
} from "../src/operation-backlog.ts";

test(
  "repeated runs Lux could not finish raise one alert that clears by itself",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `alert_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    const alerts: any[] = [];
    const alert = () => alerts[0];
    let healthy = 0;
    const monitor = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      if (request.url === "/failure") alerts.push(JSON.parse(body));
      else healthy++;
      response.end("OK");
    }).listen(0, "127.0.0.1");
    await once(monitor, "listening");
    const origin = `http://127.0.0.1:${(monitor.address() as AddressInfo).port}`;
    const pool = database();
    t.after(async () => {
      monitor.close();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);
    const store = new PostgresStore("__operations__");
    const end = async (minutesAgo: number, stopReason: string) => {
      const id = randomUUID();
      const at = new Date(Date.now() - minutesAgo * 60000).toISOString();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          `clerk:user_${id.slice(0, 8)}`,
          id,
          { state: "stopped", stopReason, createdAt: at, completedAt: at },
        ],
      );
      return id;
    };
    const check = async () => {
      await recordReconciliation(store, "completed");
      const health = await operationalHealth(store);
      await reportOperationalHeartbeat(health, {
        success: `${origin}/success`,
        failure: `${origin}/failure`,
      });
      return health.backlogs.find((item) => item.stage === "run_failures")!;
    };

    await end(5, "Stopped by user");
    await end(5, "Projected cost limit reached");
    await end(90, "Hosted agent setup failed");
    const one = await end(50, "Hosted agent setup failed");
    const single = await check();
    assert.equal(single.pending, 1);
    assert.equal(single.overdue, 0);
    assert.equal(healthy, 1);
    assert.deepEqual(alerts, []);

    const two = await end(10, "Agent session failed");
    const repeated = await check();
    assert.equal(repeated.overdue, 2);
    assert.equal(alerts.length, 1);
    assert.equal(alert().backlogs[0].stage, "run_failures");
    assert.deepEqual(
      alert().backlogs[0].samples.map((item: { runId: string }) => item.runId),
      [one, two],
    );
    assert.match(alert().backlogs[0].recovery.command, /operator\/runs/);

    // The oldest run leaves the hour in ten minutes. The dispatcher must wake
    // then to clear the alert.
    const due = (await nextDispatchDue(null))! - Date.now();
    assert(due > 9 * 60000 && due <= 10 * 60000, `due in ${due} ms`);
    await pool.query(
      "UPDATE lux_records SET data=data||jsonb_build_object('completedAt',$2::text) WHERE id=$1",
      [one, new Date(Date.now() - 61 * 60000).toISOString()],
    );
    assert.equal((await check()).overdue, 0);
    assert.equal(healthy, 2);
    assert.equal(alerts.length, 1);
    // One run in the hour raises no alert, so nothing wakes for it. The next
    // timed work is the runs' evidence expiry, weeks away.
    const later = await nextDispatchDue(null);
    assert(later === null || later - Date.now() > 24 * 60 * 60000);

    await pool.query("ANALYZE lux_records");
    await pool.query("SET enable_seqscan=off");
    const plan = JSON.stringify(
      (
        await pool.query(
          `EXPLAIN SELECT id FROM lux_records r WHERE ${(await import("../src/run-problems.ts")).recentRunProblemSql("r")}`,
        )
      ).rows,
    );
    assert.match(plan, /lux_runs_problem/);
    await mkdir("test-results/observability", { recursive: true });
    await writeFile(
      "test-results/observability/run-failure-alert.json",
      JSON.stringify(
        {
          command: "node --test test/run-failure-alert.test.ts",
          alert: alert(),
        },
        null,
        2,
      ),
    );
  },
);
