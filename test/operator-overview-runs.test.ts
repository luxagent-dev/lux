// Real hosted API -> PostgreSQL. Log queries are off; no external calls.
// Failure modes: runs Lux could not finish leave the overview saying nothing is
// wrong; a run that never started counts as fine because it shows as stopped;
// a person's own stop, a limit, or a rejected customer key raises a warning;
// the warning hides which reason is most common, or counts older runs; a run
// that failed or was stopped counts as the last success; a long run that ended
// last is missed because it started earlier; no success at all looks like one.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { readOperatorOverview } from "../src/operator-overview.ts";

test(
  "the overview warns about runs Lux could not finish and says why",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `overview_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_OPERATOR_USER_IDS: "user_platform_owner",
    });
    delete process.env.AXIOM_QUERY_TOKEN;
    const pool = database();
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);
    const save = (owner: string, minutesAgo: number, data: object) =>
      pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          owner,
          randomUUID(),
          {
            createdAt: new Date(Date.now() - minutesAgo * 60000).toISOString(),
            completedAt: new Date().toISOString(),
            ...data,
          },
        ],
      );
    const store = new PostgresStore("clerk:user_platform_owner");
    const none = await readOperatorOverview(store, { window: "15m" });
    assert("data" in none.work, JSON.stringify(none.work));
    assert.equal(none.work.data.runs.lastSucceededAt, null);
    // Runs that ended for reasons that are not a Lux problem.
    for (const data of [
      { state: "completed" },
      { state: "stopped", stopReason: "Stopped by user" },
      { state: "stopped", stopReason: "Time limit reached" },
      { state: "stopped", stopReason: "Provider access was rejected" },
    ])
      await save("clerk:user_a", 5, data);
    const ended = new Date(Date.now() + 60000).toISOString();
    await save("clerk:user_b", 300, { state: "completed", completedAt: ended });
    for (const state of ["failed", "stopped"])
      await save("clerk:user_b", 420, {
        state,
        stopReason: "Stopped by user",
        completedAt: new Date(Date.now() + 120000).toISOString(),
      });
    await save("clerk:user_a", 600, {
      state: "failed",
      stopReason: "Agent session failed",
    });
    await pool.query(
      "INSERT INTO lux_reconciliation_health(id,started_at,completed_at,failures) VALUES('dispatch',now(),now(),0)",
    );
    const quiet = await readOperatorOverview(store, { window: "1h" });
    assert("data" in quiet.work, JSON.stringify(quiet.work));
    assert.deepEqual(quiet.work.data.runs.problems, []);
    assert.doesNotMatch(JSON.stringify(quiet.status), /could not finish/);
    assert.equal(quiet.work.data.runs.lastSucceededAt, ended);

    for (const owner of ["clerk:user_a", "clerk:user_b"])
      await save(owner, 5, {
        state: "stopped",
        stopReason: "Hosted agent setup failed",
      });
    await save("clerk:user_b", 5, {
      state: "failed",
      stopReason: "Invalid agent report",
    });
    // Another window, because each one is cached.
    const busy = await readOperatorOverview(store, { window: "6h" });
    assert("data" in busy.work, JSON.stringify(busy.work));
    assert.deepEqual(busy.work.data.runs.problems, [
      { reason: "Hosted agent setup failed", runs: 2, accounts: 2 },
      { reason: "Invalid agent report", runs: 1, accounts: 1 },
    ]);
    assert.equal(
      busy.work.data.runs.buckets.reduce((sum, item) => sum + item.failed, 0),
      3,
    );
    assert.equal(busy.status.level, "warning");
    assert.equal(
      busy.status.headline,
      "Lux could not finish 3 runs in this period. Most common: Hosted agent setup failed.",
    );
    await mkdir("test-results/observability", { recursive: true });
    await writeFile(
      "test-results/observability/operator-overview-runs.json",
      JSON.stringify(
        {
          command: "node --test test/operator-overview-runs.test.ts",
          status: busy.status,
          runs: busy.work.data.runs.problems,
        },
        null,
        2,
      ),
    );
  },
);
