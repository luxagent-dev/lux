import { hostedAPI } from "../src/hosted-api.ts";
import { requiredScope } from "../src/customer-access.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
// An HTTP-successful cron must not hide per-run failures, stuck cleanup,
// schedule/delivery lag, expired evidence, or missing reconciliation.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import {
  operationalHealth,
  recordNativeProgress,
  readOperationalHealth,
  recordReconciliation,
} from "../src/operation-backlog.ts";

test(
  "operational health distinguishes progress from attempts and recovers",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url.toString() });
    const schema = `operations_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({ connectionString: url.toString() }),
      store = new PostgresStore("__operations__", pool);
    const now = Date.now(),
      old = new Date(now - 3600000).toISOString();
    const run = randomUUID(),
      stop = randomUUID(),
      agent = randomUUID();
    const stage = (
      report: Awaited<ReturnType<typeof operationalHealth>>,
      name: string,
    ) => report.backlogs.find((item) => item.stage === name)!;
    try {
      await migrate(pool);
      process.env.LUX_OPERATOR_USER_IDS = "user_operations";
      process.env.APP_ORIGIN = "https://lux.test";
      process.env.LUX_CSRF_SECRET = "operation-backlog-test";
      process.env.LUX_TEST_TRANSPORT = "1";
      const operator = new PostgresStore("clerk:user_operations", pool);
      await assert.rejects(readOperationalHealth(store), /Operator access/);
      await assert.rejects(
        readOperationalHealth(operator, {
          owner: operator.owner,
          scopes: ["read"],
        }),
        /observe/,
      );
      assert.equal(
        (
          await readOperationalHealth(operator, {
            owner: operator.owner,
            scopes: ["observe"],
          })
        ).status,
        "degraded",
      );

      assert.equal((await operationalHealth(store)).status, "degraded");
      assert.equal(requiredScope("GET", "/api/v1/operator/health"), "observe");
      const grant = {
        id: "operations-fixture",
        owner: operator.owner,
        scopes: ["observe"],
      };
      const external = await hostedAPI(
        new Request("https://lux.test/api/v1/operator/health"),
        operator.owner,
        grant,
        operator,
      );
      assert.equal(external.status, 200);
      assert.equal((await external.json()).status, "degraded");
      await assert.rejects(
        hostedAPI(
          new Request("https://lux.test/api/v1/operator/health"),
          operator.owner,
          { ...grant, scopes: ["read"] },
          operator,
        ),
        /permit/,
      );
      const mcp = await callCustomerTool(
        "lux_get_operator_health",
        {},
        grant,
        undefined,
        async (request, owner, access) =>
          hostedAPI(request, owner, access, operator),
      );
      assert(!mcp.isError, JSON.stringify(mcp));
      await recordReconciliation(store, "started");
      await recordReconciliation(store, "completed");
      assert.equal((await operationalHealth(store)).status, "healthy");
      for (const [id, data] of [
        [
          run,
          {
            state: "running",
            vanillaCheckedAt: now,
            nativeLastReconciledAt: old,
            nativeReconciliationFailures: 3,
          },
        ],
        [
          stop,
          {
            state: "stopping",
            stoppingAt: old,
            nativeLastReconciledAt: old,
            nativeReconciliationFailures: 5,
          },
        ],
      ] as const)
        await pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES('clerk:fixture','run',$1,$2)",
          [
            id,
            JSON.stringify({
              id,
              execution: "openai_hosted",
              createdAt: old,
              updatedAt: new Date(now).toISOString(),
              sessionAttempt: randomUUID(),
              privatePassword: "must-not-appear",
              ...data,
            }),
          ],
        );
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES('clerk:fixture','agent',$1,$2)",
        [
          agent,
          JSON.stringify({
            id: agent,
            intervalMinutes: 1,
            nextRunAt: now - 3600000,
          }),
        ],
      );
      const uncertain = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES('clerk:fixture','run',$1,jsonb_build_object('id',$1::uuid::text,'execution','openai_hosted','state','blocked','completedAt',$2::text,'createdAt',$2::text,'uncertainWrite',true))",
        [uncertain, old],
      );
      const vaultRun = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES('clerk:fixture','run',$1,jsonb_build_object('id',$1::uuid::text,'execution','openai_hosted','state','blocked','completedAt',$2::text,'createdAt',$2::text,'apiVault',jsonb_build_object('operationId',$3::text,'state','creating')))",
        [vaultRun, old, randomUUID()],
      );
      // A finished run still needs cleanup while one of its resources is
      // unfinished. A run that matches twice is counted once.
      const resourceRun = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES('clerk:fixture','run',$1,jsonb_build_object('id',$1::uuid::text,'state','completed','completedAt',$2::text,'createdAt',$2::text))",
        [resourceRun, old],
      );
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) SELECT 'clerk:fixture','resource',gen_random_uuid(),jsonb_build_object('runId',run_id::text,'state',state) FROM (VALUES($1::uuid,'pending'),($1::uuid,'complete'),($2::uuid,'failed')) x(run_id,state)",
        [resourceRun, vaultRun],
      );
      const workerRun = randomUUID();
      await pool.query(
        "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,state,attempt_id,created_at,expires_at,heartbeat_at) VALUES($1,'clerk:fixture','hash','encrypted','blocked',$2,$3,now(),$3)",
        [workerRun, randomUUID(), old],
      );
      const hook = randomUUID(),
        delivery = randomUUID(),
        expiredRun = randomUUID(),
        evidence = randomUUID();
      await pool.query(
        "INSERT INTO lux_webhooks(id,owner,kind,target_box) VALUES($1,'clerk:fixture','automation','encrypted')",
        [hook],
      );
      await pool.query(
        "INSERT INTO lux_webhook_deliveries(id,owner,webhook_id,finding_id,status,attempts,created_at,event_payload) VALUES($1,'clerk:fixture',$2,$3,'failed',5,$4,'{}')",
        [delivery, hook, randomUUID(), old],
      );
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES('clerk:fixture','run',$1::uuid,jsonb_build_object('id',$1::uuid::text,'state','blocked','completedAt',now()-interval '90 days','createdAt',now()-interval '90 days')),('clerk:fixture','evidence',$2::uuid,jsonb_build_object('id',$2::uuid::text,'runId',$1::uuid::text))",
        [expiredRun, evidence],
      );
      const recentFailure = randomUUID();
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data) SELECT 'clerk:fixture','run',id,jsonb_build_object('id',id,'execution','openai_hosted','state','running','createdAt',now()-interval '1 hour','nativeLastReconciledAt',now()-interval '4 minutes') FROM (SELECT gen_random_uuid() id FROM generate_series(1,12)) x`,
      );
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES('clerk:fixture','run',$1,jsonb_build_object('id',$1::uuid::text,'execution','openai_hosted','state','running','createdAt',now(),'nativeLastReconciledAt',now(),'nativeReconciliationFailures',3))",
        [recentFailure],
      );
      const report = await operationalHealth(store);
      assert.equal(report.status, "degraded");
      assert.equal(stage(report, "run_reconciliation").overdue, 4);
      assert.equal(stage(report, "stop_cleanup").overdue, 4);
      assert.equal(stage(report, "stop_cleanup").pending, 4);
      assert(
        stage(report, "stop_cleanup").samples.some(
          (sample) => sample.runId === resourceRun,
        ),
        "A finished run cannot hide an unfinished resource",
      );
      assert(
        stage(report, "stop_cleanup").samples.some(
          (sample) => sample.runId === vaultRun,
        ),
        "Closing a run cannot hide an unconfirmed provider vault",
      );
      assert.equal(stage(report, "schedule").overdue, 1);
      assert.equal(stage(report, "notification").overdue, 1);
      assert.equal(stage(report, "retention").overdue, 1);
      assert(
        stage(report, "run_reconciliation").samples.some(
          (sample) => sample.runId === run && sample.failures === 3,
        ),
      );
      assert(
        stage(report, "run_reconciliation").samples.some(
          (sample) => sample.runId === recentFailure,
        ),
        "Repeated failures must remain in bounded samples ahead of healthy runs",
      );
      assert(!JSON.stringify(report).includes("must-not-appear"));
      assert(report.backlogs.every((item) => item.samples.length <= 10));
      await recordReconciliation(store, "failed");
      assert.equal((await operationalHealth(store)).reconciliation.failures, 1);
      await pool.query(
        "UPDATE lux_records SET data=data||jsonb_build_object('state','stopped','completedAt',now(),'nativeReconciliationFailures',0,'uncertainWrite',false) WHERE kind='run'",
      );
      await pool.query(
        "UPDATE lux_records SET data=data||jsonb_build_object('intervalMinutes',0) WHERE kind='agent'",
      );
      await pool.query(
        "UPDATE lux_records SET data=jsonb_set(data,'{apiVault,state}','\"deleted\"') WHERE id=$1",
        [vaultRun],
      );
      await pool.query(
        "UPDATE lux_records SET data=data||jsonb_build_object('state','complete') WHERE kind='resource'",
      );
      await pool.query("UPDATE lux_jobs SET state='retired'");
      await pool.query("UPDATE lux_webhook_deliveries SET status='delivered'");
      await pool.query("DELETE FROM lux_records WHERE kind='evidence'");
      await recordReconciliation(store, "completed");
      assert.equal((await operationalHealth(store)).status, "healthy");
      await pool.query(
        "UPDATE lux_reconciliation_health SET completed_at=now()-interval '1 hour'",
      );
      assert.equal((await operationalHealth(store)).status, "degraded");
      await recordReconciliation(store, "completed");
      const recovered = await operationalHealth(store);
      assert.equal(recovered.status, "healthy");
      const lifecycle = new PostgresStore("clerk:clock", pool);
      const clockProject = await lifecycle.insert(
        "project",
        projectSchema.parse({ origin: "https://clock.example.test" }),
      );
      const clockAgent = await lifecycle.insert(
        "agent",
        agentSchema.parse({ projectId: clockProject.id, mode: "vanilla" }),
      );
      const clockRun = await lifecycle.insert("run", {
        agentId: clockAgent.id,
        snapshot: { project: clockProject, agent: clockAgent },
        state: "running",
        phase: "explore",
        verifierSessionIds: [],
        actions: 0,
        deadline: Date.now() + 60000,
        cleanPasses: 0,
        discoveryVersion: 1,
      });
      const stopping = await lifecycle.update("run", clockRun.id, {
        state: "stopping",
      });
      assert(stopping.stoppingAt);
      const cleaning = await lifecycle.update("run", clockRun.id, {
        state: "cleaning",
      });
      assert.equal(cleaning.stoppingAt, stopping.stoppingAt);
      await lifecycle.update("run", clockRun.id, { state: "stopped" });
      const continued = await lifecycle.update("run", clockRun.id, {
        state: "queued",
        continuation: {
          number: 1,
          createdAt: new Date().toISOString(),
          actionLimit: 40,
          toolCallLimit: 100,
          minutes: 1,
        },
      });
      assert.equal(continued.stoppingAt, undefined);
      await recordNativeProgress(lifecycle, clockRun.id, true);
      const successAt = (await lifecycle.get("run", clockRun.id))
        .nativeLastReconciledAt;
      assert(successAt);
      for (let index = 0; index < 3; index++)
        await recordNativeProgress(lifecycle, clockRun.id, false);
      const failed = await lifecycle.get("run", clockRun.id);
      assert.equal(failed.nativeLastReconciledAt, successAt);
      assert.equal(failed.nativeReconciliationFailures, 3);
      assert.equal((await operationalHealth(store)).status, "degraded");
      await recordNativeProgress(lifecycle, clockRun.id, true);
      assert.equal(
        (await lifecycle.get("run", clockRun.id)).nativeReconciliationFailures,
        0,
      );
      assert.equal((await operationalHealth(store)).status, "healthy");

      await mkdir("test-results/queue/readiness/f08-progress", {
        recursive: true,
      });
      await writeFile(
        "test-results/queue/readiness/f08-progress/receipt.json",
        JSON.stringify(
          {
            passed: true,
            missingCronDetected: true,
            recentAttemptDoesNotHideFailure: true,
            secretFree: true,
            report,
            recovered,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
