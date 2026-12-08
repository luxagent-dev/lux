import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import type { TokenUsage } from "openai/resources/beta/agents/agents";
import type { Run } from "../src/domain.ts";
import { MODEL } from "../src/domain.ts";
import { modelPrice } from "../src/models.ts";
import { PostgresStore } from "../src/postgres.ts";
import {
  accountCost,
  runSourceCosts,
  modelEstimate,
  recordModelUsage,
  runCost,
  workerEstimate,
} from "../src/costs.ts";
import { enforceCostBudget } from "../src/worker-api.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";

test("token and worker estimates keep cached tokens and sub-cent charges", () => {
  const usage = {
    input_tokens: 100000,
    input_tokens_details: { cached_tokens: 40000 },
    output_tokens: 10000,
    output_tokens_details: { reasoning_tokens: 3000 },
    total_tokens: 110000,
  } satisfies TokenUsage;
  assert.deepEqual(modelEstimate(usage), {
    input: 100000,
    cached: 40000,
    output: 10000,
    reasoning: 3000,
    micros: 224000,
  });
  assert.equal(
    workerEstimate("2026-09-24T00:00:00Z", "2026-09-24T00:12:00Z", 8570),
    6171,
  );
  assert.equal(workerEstimate(null, "2026-09-24T00:12:00Z", 8570), null);
  assert.throws(() =>
    modelEstimate({
      ...usage,
      input_tokens_details: { cached_tokens: 100001 },
    }),
  );
});

test("saved run terms survive a billing mode and model price change", async () => {
  const previous = process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
  const usage = {
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 0,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 1000,
  } satisfies TokenUsage;
  const price = {
    version: "saved-rate",
    inputMicrosPerMillion: 1000000,
    cachedInputMicrosPerMillion: 0,
    outputMicrosPerMillion: 0,
  };
  const store = {
    owner: "clerk:test",
    query: async (sql: string) => ({
      rows: sql.includes("FROM lux_model_usage")
        ? [
            {
              session_id: "s",
              turn_id: "__session__",
              phase: "explore",
              model: MODEL,
              state: "estimated",
              input_tokens: "1000",
              cached_input_tokens: "0",
              output_tokens: "0",
              reasoning_tokens: "0",
              estimated_usd_micros: "1000",
              price_version: "saved-rate",
            },
          ]
        : sql.includes("FROM lux_reservations")
          ? [
              {
                attempt_id: "a",
                machine_id: "m",
                machine_started_at: new Date(),
                machine_stopped_at: new Date(),
                worker_region: "iad",
                worker_size: "shared",
                worker_price_version: "saved",
                worker_nanos_per_second: "1",
                worker_estimated_usd_micros: "0",
                settled_at: new Date(),
                charged_minutes: 1,
              },
            ]
          : [{ session_id: "s" }],
    }),
  } as unknown as PostgresStore;
  try {
    assert.equal(modelEstimate(usage, price)?.micros, 1000);
    const byok = {
      id: randomUUID(),
      state: "completed",
      snapshot: { agent: { maxCostCents: 100 } },
      billing: { mode: "customer_key", markupPercent: 0, modelPrice: price },
    } as Run;
    const prepaid = {
      ...byok,
      billing: {
        ...byok.billing!,
        mode: "prepaid" as const,
        markupPercent: 30,
      },
    } as Run;
    process.env.LUX_HOSTED_ANTHROPIC_API_KEY = "sk-ant-lux-test";
    assert.equal((await runCost(store, byok)).model.estimatedMicros, 1000);
    assert.equal((await runCost(store, byok)).budgetKind, "projected");
    delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
    const report = await runCost(store, prepaid);
    assert.equal(report.model.estimatedMicros, 1300);
    assert.equal(report.markupPercent, 30);
  } finally {
    if (previous === undefined) delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
    else process.env.LUX_HOSTED_ANTHROPIC_API_KEY = previous;
  }
});

test("vanilla runs include hosted sandbox time without a worker reservation", async () => {
  const store = {
    owner: "clerk:test",
    query: async (sql: string) => ({
      rows: sql.includes("FROM lux_sessions")
        ? [{ session_id: "session" }]
        : sql.includes("FROM lux_model_usage")
          ? [
              {
                session_id: "session",
                turn_id: "__session__",
                state: "estimated",
                estimated_usd_micros: "2000",
                input_tokens: "10000",
                cached_input_tokens: "0",
                output_tokens: "0",
              },
            ]
          : [],
    }),
  } as unknown as PostgresStore;
  const run = {
    id: randomUUID(),
    createdAt: "2026-09-26T00:00:00Z",
    vanillaStartedAt: "2026-09-26T00:00:00Z",
    completedAt: "2026-09-26T00:10:00Z",
    state: "completed",
    snapshot: { agent: { mode: "vanilla", maxCostCents: 100 } },
    billing: { mode: "prepaid", markupPercent: 0 },
  } as Run;
  const cost = await runCost(store, run);
  assert.equal(cost.sandbox.estimatedMicros, 15000);
  assert.equal(cost.totalEstimatedMicros, 17000);
  assert.equal(cost.status, "estimated");
  run.completedAt = "2026-09-26T00:10:01Z";
  assert.equal((await runCost(store, run)).sandbox.estimatedMicros, 16500);
});

test(
  "cost records are owned, idempotent, and do not count a session twice",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url });
    const schema = `costs_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({ connectionString: isolated.href });
    const store = new PostgresStore("clerk:user_cost_owner", pool);
    const other = new PostgresStore("clerk:other_owner", pool);
    const operator = new PostgresStore("clerk:user_cost_operator", pool);
    const run = {
      id: randomUUID(),
      phase: "explore",
      state: "completed",
      model: "gpt-6-luna",
      billing: {
        mode: "customer_key",
        modelPayer: "customer",
        markupPercent: 0,
        modelPrice: modelPrice("gpt-6-luna"),
      },
      snapshot: { agent: { maxCostCents: 10 } },
    } as unknown as Run;
    const attempt = randomUUID();
    const usage = {
      input_tokens: 100000,
      input_tokens_details: { cached_tokens: 40000 },
      output_tokens: 10000,
      output_tokens_details: { reasoning_tokens: 3000 },
      total_tokens: 110000,
    } satisfies TokenUsage;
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
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          store.owner,
          run.id,
          {
            ...run,
            source: "slack",
            createdAt: new Date().toISOString(),
            snapshot: { agent: { mode: "first", maxCostCents: 10 } },
          },
        ],
      );
      await store.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase,closed) VALUES('session-a',$1,$2,$3,'explore',true)",
        [run.id, store.owner, attempt],
      );
      await recordModelUsage(
        store,
        run,
        attempt,
        "session-a",
        "turn-a",
        "completed",
        usage,
      );
      await recordModelUsage(
        store,
        run,
        attempt,
        "session-a",
        "turn-a",
        "completed",
        usage,
      );
      await recordModelUsage(
        store,
        run,
        attempt,
        "session-a",
        "__session__",
        "idle",
        usage,
      );
      await store.query(
        `INSERT INTO lux_reservations
          (attempt_id,run_id,owner,month,reserved_minutes,charged_minutes,settled_at,
           worker_app,worker_nanos_per_second,machine_started_at,machine_stopped_at,
           worker_estimated_usd_micros)
         VALUES($1,$2,$3,'2026-09-01',30,12,now(),'lux-workers',8570,
           '2026-09-24T00:00:00Z','2026-09-24T00:12:00Z',6171)`,
        [attempt, run.id, store.owner],
      );
      const report = await runCost(store, run);
      assert.equal(report.model.estimatedMicros, 11400);
      assert.equal(report.worker.estimatedMicros, 6171);
      assert.equal(report.totalEstimatedMicros, 17571);
      assert.equal(report.status, "estimated");
      assert.deepEqual((await runSourceCosts(store)).sources, [
        {
          source: "slack",
          runs: 1,
          modelEstimatedMicros: 11400,
          workerEstimatedMicros: 6171,
          sandboxEstimatedMicros: 0,
        },
      ]);
      assert.equal((await accountCost(other)).modelEstimatedMicros, 0);
      const account = await accountCost(store);
      assert.equal(account.modelEstimatedMicros, 11400);
      assert.equal(account.workerEstimatedMicros, 6171);
      const prepaidRun = {
        ...run,
        id: randomUUID(),
        billing: {
          mode: "prepaid" as const,
          modelPayer: "customer" as const,
          markupPercent: 30,
          modelPrice: {
            version: "saved-rate",
            inputMicrosPerMillion: 200000,
            cachedInputMicrosPerMillion: 20000,
            outputMicrosPerMillion: 1200000,
          },
        },
      };
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [store.owner, prepaidRun.id, { billing: prepaidRun.billing }],
      );
      await store.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase,closed) VALUES('session-b',$1,$2,$3,'explore',true)",
        [prepaidRun.id, store.owner, randomUUID()],
      );
      await recordModelUsage(
        store,
        prepaidRun,
        randomUUID(),
        "session-b",
        "__session__",
        "idle",
        usage,
      );
      const previousMode = process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
      try {
        process.env.LUX_HOSTED_ANTHROPIC_API_KEY = "sk-ant-lux-test";
        assert.equal((await accountCost(store)).modelEstimatedMicros, 43640);
        delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
        assert.equal((await accountCost(store)).modelEstimatedMicros, 43640);
        assert.equal(
          (await runCost(store, prepaidRun)).model.estimatedMicros,
          32240,
        );
      } finally {
        if (previousMode === undefined)
          delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
        else process.env.LUX_HOSTED_ANTHROPIC_API_KEY = previousMode;
      }
      const activeAttempt = randomUUID();
      await store.query(
        `INSERT INTO lux_reservations
          (attempt_id,run_id,owner,month,reserved_minutes,worker_nanos_per_second,
           machine_started_at)
         VALUES($1,$2,$3,'2026-09-01',30,8570,now()-interval '2 minutes')`,
        [activeAttempt, run.id, store.owner],
      );
      const activeAccount = await accountCost(store);
      assert(
        activeAccount.workerEstimatedMicros > account.workerEstimatedMicros,
      );
      assert.equal(activeAccount.pendingAttempts, 1);
      await store.query(
        "DELETE FROM lux_reservations WHERE owner=$1 AND attempt_id=$2",
        [store.owner, activeAttempt],
      );
      await store.query(
        `INSERT INTO lux_cost_reconciliations
          (owner,provider,period_start,period_end,scope,actual_usd_micros,source,actor)
         VALUES($1,'fly','2026-09-24','2026-09-25','lux-workers',7000,'invoice-1','operator')`,
        [store.owner],
      );
      const reconciled = (await accountCost(store)).reconciliations[0]!;
      assert.equal(reconciled.actual_usd_micros, 7000);
      assert.equal(reconciled.period_estimated_usd_micros, 6171);
      assert.equal(reconciled.unallocated_usd_micros, 829);
      const priorOperatorIds = process.env.LUX_OPERATOR_USER_IDS;
      const priorSecret = process.env.LUX_CSRF_SECRET;
      const priorOrigin = process.env.APP_ORIGIN;
      process.env.LUX_OPERATOR_USER_IDS = "user_cost_operator";
      process.env.LUX_CSRF_SECRET = "cost-test-secret";
      process.env.APP_ORIGIN = "https://lux.test";
      try {
        const request = (actualUsdMicros: number) =>
          new Request(
            "https://lux.test/api/operator/accounts/user_cost_owner/cost-reconciliation",
            {
              method: "PUT",
              headers: {
                "content-type": "application/json",
                origin: "https://lux.test",
                "x-lux-csrf": csrf(operator.owner),
              },
              body: JSON.stringify({
                provider: "fly",
                periodStart: "2026-09-24",
                periodEnd: "2026-09-25",
                scope: "lux-workers",
                actualUsdMicros,
                source: "invoice-2",
              }),
            },
          );
        assert.equal(
          (await hostedAPI(request(7100), operator.owner, undefined, operator))
            .status,
          200,
        );
        assert.equal(
          (await hostedAPI(request(7100), operator.owner, undefined, operator))
            .status,
          200,
        );
        assert.equal(
          (
            await store.query(
              "SELECT count(*)::int AS count FROM lux_cost_reconciliation_audit WHERE owner=$1",
              [store.owner],
            )
          ).rows[0]!.count,
          1,
        );
        assert.equal(
          (await accountCost(store)).reconciliations[0]!.actual_usd_micros,
          7100,
        );
      } finally {
        if (priorOperatorIds === undefined)
          delete process.env.LUX_OPERATOR_USER_IDS;
        else process.env.LUX_OPERATOR_USER_IDS = priorOperatorIds;
        if (priorSecret === undefined) delete process.env.LUX_CSRF_SECRET;
        else process.env.LUX_CSRF_SECRET = priorSecret;
        if (priorOrigin === undefined) delete process.env.APP_ORIGIN;
        else process.env.APP_ORIGIN = priorOrigin;
      }
      await recordModelUsage(
        store,
        run,
        attempt,
        "session-a",
        "turn-b",
        "failed",
        null,
      );
      assert.equal((await runCost(store, run)).status, "estimated");
      await store.query(
        "UPDATE lux_model_usage SET state='unknown',estimated_usd_micros=NULL WHERE session_id='session-a' AND turn_id='__session__'",
      );
      assert.equal((await runCost(store, run)).status, "incomplete");
      const limited = {
        id: randomUUID(),
        phase: "explore",
        state: "running",
        snapshot: { agent: { maxCostCents: 1 } },
      } as Run;
      await store.query(
        `INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)`,
        [store.owner, limited.id, JSON.stringify(limited)],
      );
      await store.query(
        `INSERT INTO lux_reservations
          (attempt_id,run_id,owner,month,reserved_minutes,charged_minutes,settled_at,
           worker_nanos_per_second,machine_started_at,machine_stopped_at,
           worker_estimated_usd_micros)
         VALUES($1,$2,$3,'2026-09-01',30,60,now(),8570,
           '2026-09-24T00:00:00Z','2026-09-24T01:00:00Z',30852)`,
        [randomUUID(), limited.id, store.owner],
      );
      await enforceCostBudget(store, limited, false);
      assert.equal((await store.get("run", limited.id)).state, "stopping");
      assert.equal((await store.forRun("event", limited.id)).length, 1);
      await enforceCostBudget(store, limited, false);
      assert.equal((await store.forRun("event", limited.id)).length, 1);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
