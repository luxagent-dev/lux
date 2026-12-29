// Failure cases: a failed cleanup query aborts the dispatch tick, so workers
// whose heartbeat expired are never retired and their Machines keep running;
// the failure is swallowed without a log; or the cleanup is skipped for good
// instead of being tried again on the next tick; or a slow GitHub answer to a
// deployment retry uses up the tick, so silent workers keep running; or the
// deployment retry is then never made.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { S3Client } from "@aws-sdk/client-s3";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";
import { dispatch } from "../src/dispatch.ts";
import type { WorkerHost } from "../src/worker-host.ts";

test(
  "failed cleanup and slow deployment retries do not stop worker reconciliation",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const previous = { ...process.env };
    const testDatabase = `lux_test_housekeeping_${randomUUID().replaceAll("-", "")}`;
    assert.match(
      new URL(process.env.LUX_TEST_DATABASE_URL!).pathname,
      /^\/lux_test_[a-z0-9_]+$/,
    );
    const admin = new Pool({
      connectionString: process.env.LUX_TEST_DATABASE_URL,
    });
    await admin.query(`CREATE DATABASE ${testDatabase}`);
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    url.pathname = "/" + testDatabase;
    url.searchParams.delete("options");
    Object.assign(process.env, {
      DATABASE_URL: url.toString(),
      LUX_RUNTIME: "hosted",
      LUX_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
      S3_BUCKET: "test",
      AWS_REGION: "us-east-1",
    });
    delete process.env.LUX_RUNTIME_DATABASE_URL;
    const pool = database();
    const store = new PostgresStore(`clerk:housekeeping-${randomUUID()}`, pool);
    const runId = randomUUID();
    const attempt = randomUUID();
    t.mock.method(S3Client.prototype, "send", async () => ({ Contents: [] }));
    let clock = 0;
    let slowAnswers = 0;
    const now = Date.now.bind(Date);
    t.mock.method(Date, "now", () => now() + clock);
    t.mock.method(globalThis, "fetch", async (input: string | URL) => {
      if (String(input) === "https://api.github.com/repos/acme/shop") {
        // Lux waits up to 12 seconds for GitHub. Two of these pass 15 seconds.
        clock += 8000;
        slowAnswers++;
      }
      return Response.json(
        { error: { message: "Not available in this test" } },
        {
          status: 503,
        },
      );
    });
    const errors: string[] = [];
    t.mock.method(console, "error", (...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
    const host: WorkerHost = {
      list: async () => [],
      get: async () => null,
      create: async () => assert.fail("Reconciliation cannot start a worker"),
      destroy: async () => {},
    };
    try {
      await migrate(pool);
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          store.owner,
          runId,
          {
            id: runId,
            agentId: randomUUID(),
            state: "running",
            phase: "explore",
            createdAt: new Date().toISOString(),
            snapshot: {
              agent: { maxCostCents: 100, maxMinutes: 5, mode: "first" },
              project: {},
            },
          },
        ],
      );
      // The worker last reported ten minutes ago, past the 3-minute limit.
      await store.query(
        "INSERT INTO lux_jobs(run_id,owner,attempt_id,token_hash,token_box,state,machine_id,started_at,heartbeat_at,expires_at) VALUES($1,$2,$3,'test','test','active','machine-1',now()-interval '10 minutes',now()-interval '10 minutes',now()+interval '1 hour')",
        [runId, store.owner, attempt],
      );
      // Break one per-minute cleanup query the way a missing grant or a
      // dropped relation would.
      await pool.query(
        "ALTER TABLE lux_connection_requests RENAME TO lux_connection_requests_unavailable",
      );

      await dispatch(host, undefined, false);

      const job = (
        await store.query("SELECT state FROM lux_jobs WHERE run_id=$1", [runId])
      ).rows[0];
      assert.notEqual(job.state, "active", "Retire the silent worker");
      const run = await store.get("run", runId);
      assert.notEqual(run.state, "running");
      assert(
        errors.some((line) => line.includes("cleanup")),
        "Log the failed cleanup so an operator can see it",
      );

      // The cleanup runs again once the table is back.
      await pool.query(
        "ALTER TABLE lux_connection_requests_unavailable RENAME TO lux_connection_requests",
      );
      await dispatch(host, undefined, false);

      // Two deployments wait for a retry while GitHub is slow, and the worker
      // is silent again.
      const agentId = randomUUID();
      const ruleId = randomUUID();
      await store.query(
        "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,42,'fixture',1,$2)",
        [store.owner, seal("token", `${store.owner}:42:github:access`)],
      );
      await store.query(
        "INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id) VALUES($1,$2,42,34,'acme/shop',$3)",
        [ruleId, store.owner, agentId],
      );
      await store.query(
        `INSERT INTO lux_deployment_events(rule_id,deployment_id,status_id,result,next_attempt_at,retry_agent_id,retry_installation_id,retry_repository)
         SELECT $1,id,id+100,'pending',now()-interval '1 minute',$2,42,'acme/shop' FROM generate_series(1,2) id`,
        [ruleId, agentId],
      );
      await store.query(
        "UPDATE lux_jobs SET state='active',error=NULL WHERE run_id=$1",
        [runId],
      );
      await store.query(
        "UPDATE lux_records SET data=data||'{\"state\":\"running\"}' WHERE id=$1",
        [runId],
      );
      await dispatch(host);
      const slow = (
        await store.query("SELECT state FROM lux_jobs WHERE run_id=$1", [runId])
      ).rows[0];
      assert.equal(slowAnswers, 2, "Retry both deployments");
      assert.notEqual(slow.state, "active", "Retire the silent worker first");

      await mkdir("test-results/dispatch-housekeeping", { recursive: true });
      await writeFile(
        "test-results/dispatch-housekeeping/receipt.json",
        JSON.stringify(
          {
            passed: true,
            brokenCleanup: "lux_connection_requests",
            jobStateAfterTick: job.state,
            runStateAfterTick: run.state,
            cleanupFailureLogged: true,
            jobStateAfterSlowDeploymentRetries: slow.state,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP DATABASE ${testDatabase} WITH (FORCE)`);
      await admin.end();
      for (const name of Object.keys(process.env))
        if (!(name in previous)) delete process.env[name];
      Object.assign(process.env, previous);
    }
  },
);
