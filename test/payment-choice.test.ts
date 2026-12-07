import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";
import { Runner } from "../src/runner.ts";
import { accountProvider } from "../src/account-openai.ts";
import { AgentsAPI } from "../src/provider.ts";
import { enqueue } from "../src/hosted-runs.ts";
import { agentSchema, projectSchema, MODEL } from "../src/domain.ts";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";
import { recordModelUsage } from "../src/costs.ts";
import { settlePrepaid } from "../src/prepaid.ts";
import { customerInputSchemas } from "../src/customer-inputs.ts";

// Failure paths: implicit key fallback, wrong payer, missing key/credits, credits
// while disabled, credits for a provider without an in-turn limit, credits on a
// local worker, the daily platform limit, a failed start keeping its hold, the
// customer's key used for a credit run, and settlement that charges past the hold.
test(
  "credit runs use Lux's Anthropic key within a held budget and own-key runs are unchanged",
  {
    skip: !process.env.LUX_TEST_DATABASE_URL,
  },
  async (t) => {
    const previous = { ...process.env };
    const schema = `payment_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({
      connectionString: process.env.LUX_TEST_DATABASE_URL,
    });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.toString(),
      APP_ORIGIN: "https://lux.test",
      LUX_BILLING_MODE: "prepaid",
      OPENAI_API_KEY: "sk-platform-payment-test",
      LUX_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
    });
    for (const name of [
      "LUX_CSRF_SECRET",
      "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
      "CLERK_SECRET_KEY",
      "CLERK_WEBHOOK_SIGNING_SECRET",
      "CRON_SECRET",
      "FLY_APP",
      "FLY_API_TOKEN",
      "FLY_IMAGE",
      "S3_BUCKET",
      "AWS_REGION",
      "METRONOME_API_TOKEN",
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
      "LUX_METRONOME_RATE_CARD_ID",
      "LUX_METRONOME_CREDIT_PRODUCT_ID",
      "LUX_METRONOME_DELIVERY_METHOD_ID",
      "LUX_STRIPE_CREDIT_PRODUCT_ID",
    ])
      process.env[name] ||= "payment-test";
    const pool = database();
    await migrate(pool);
    const store = new PostgresStore(`clerk:payment-${randomUUID()}`);
    let card = false;
    const anthropicKeys = new Set<string>();
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url.includes("api.stripe.com"))
          return Response.json({
            data: card ? [{ id: "pm_test", type: "card" }] : [],
          });
        if (new URL(request.url).origin === "https://api.anthropic.com") {
          anthropicKeys.add(
            request.headers.get("x-api-key") ||
              request.headers.get("authorization")?.replace(/^Bearer /, "") ||
              "",
          );
          const path = new URL(request.url).pathname;
          if (path.startsWith("/v1/models/"))
            return Response.json({
              id: path.split("/").at(-1),
              type: "model",
              display_name: "Claude",
              created_at: "2026-01-01T00:00:00Z",
            });
          assert.equal(path, "/v1/sessions");
          return Response.json({ data: [], has_more: false });
        }
        assert.equal(new URL(request.url).origin, "https://api.openai.com");
        assert.equal(
          request.headers.get("authorization"),
          "Bearer sk-customer-payment-test",
        );
        return Response.json({ id: MODEL, object: "model", owned_by: "test" });
      },
    );
    const api = async (path: string, body?: unknown, method = "POST") =>
      hostedAPI(
        new Request(`https://lux.test/api/v1${path}`, {
          method,
          headers: { "content-type": "application/json" },
          body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
        }),
        store.owner,
        {
          id: "payment-test",
          owner: store.owner,
          scopes: ["read", "run", "credentials"],
        },
      );
    try {
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.com" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          mode: "first",
          projectId: project.id,
          maxMinutes: 1,
          maxActions: 5,
          maxCostCents: 100,
        }),
      );
      const runPath = `/agents/${agent.id}/runs`;
      const checkPath = `/agents/${agent.id}/preflight`;
      assert(
        customerInputSchemas["POST /agents/{id}/runs"]!.safeParse({
          paymentMethod: "customer_key",
        }).success,
      );
      assert(
        !customerInputSchemas["POST /agents/{id}/runs"]!.safeParse({
          paymentMethod: "fallback",
        }).success,
      );
      await store.query(
        "INSERT INTO lux_prepaid_accounts(owner,stripe_customer_id,metronome_customer_id,metronome_contract_id,available_usd_micros) VALUES($1,'cus_payment',$2,$3,0)",
        [store.owner, randomUUID(), randomUUID()],
      );
      await assert.rejects(
        () => api(runPath, { paymentMethod: "customer_key" }),
        { code: "openai_key_required", status: 409 },
      );
      card = true;
      await assert.rejects(
        () => api(runPath, { paymentMethod: "customer_key" }),
        { code: "openai_key_required", status: 409 },
      );
      await api(
        "/account/openai-key",
        { apiKey: "sk-customer-payment-test" },
        "PUT",
      );
      const status = await (
        await api("/account/openai-key", undefined, "GET")
      ).json();
      assert.equal(status.validated, true);
      assert(!JSON.stringify(status).includes("sk-customer"));
      const nativePreflight = await (
        await api(checkPath, { paymentMethod: "customer_key" })
      ).json();
      assert.equal(nativePreflight.ready, true);
      await store.query(
        "UPDATE lux_prepaid_accounts SET available_usd_micros=1000000 WHERE owner=$1",
        [store.owner],
      );
      type Check = { label: string; status: string; detail: string };
      const check = (body: { checks: Check[] }, label: string) =>
        body.checks.find((item) => item.label === label)!;
      const balance = async () =>
        Number(
          (
            await store.query(
              "SELECT available_usd_micros FROM lux_prepaid_accounts WHERE owner=$1",
              [store.owner],
            )
          ).rows[0].available_usd_micros,
        );
      const claudeAgent = async (origin: string) =>
        store.insert(
          "agent",
          agentSchema.parse({
            mode: "first",
            projectId: (
              await store.insert("project", projectSchema.parse({ origin }))
            ).id,
            maxMinutes: 1,
            maxActions: 5,
            maxCostCents: 100,
            model: "claude-sonnet-5-5",
          }),
        );
      const claude = await claudeAgent("https://claude.example.com");
      const claudeRuns = `/agents/${claude.id}/runs`;
      const claudeCheck = `/agents/${claude.id}/preflight`;
      // Credits stay off until Lux has its own Anthropic key.
      await assert.rejects(
        () => api(claudeRuns, { paymentMethod: "prepaid" }),
        /credits are unavailable/i,
      );
      process.env.LUX_HOSTED_ANTHROPIC_API_KEY = "sk-ant-lux-service";
      // OpenAI sessions stop only between turns, so credits refuse OpenAI models.
      for (const scheduled of [false, true]) {
        await assert.rejects(
          enqueue(store, agent.id, scheduled, undefined, undefined, "prepaid"),
          /Claude model/,
        );
        await assert.rejects(
          new Runner(store).startRun(
            agent.id,
            scheduled,
            undefined,
            undefined,
            "prepaid",
          ),
          /Claude model/,
        );
      }
      await assert.rejects(
        () => api(runPath, { paymentMethod: "prepaid" }),
        /Claude model/,
      );
      const openaiCredit = await (
        await api(checkPath, { paymentMethod: "prepaid" })
      ).json();
      assert.equal(openaiCredit.ready, false);
      assert.match(check(openaiCredit, "OpenAI access").detail, /Claude model/);
      await store.update("agent", claude.id, { execution: "local_worker" });
      await assert.rejects(
        enqueue(store, claude.id, false, undefined, undefined, "prepaid"),
        /local worker/,
      );
      await store.update("agent", claude.id, { execution: undefined });
      // Too little credit: preflight says why, and a start holds nothing.
      await store.query(
        "UPDATE lux_prepaid_accounts SET available_usd_micros=500000 WHERE owner=$1",
        [store.owner],
      );
      const short = await (
        await api(claudeCheck, { paymentMethod: "prepaid" })
      ).json();
      assert.equal(short.ready, false);
      assert.equal(check(short, "Credits").status, "fail");
      assert.match(check(short, "Credits").detail, /\$1\.00.*\$0\.50/);
      await assert.rejects(
        () => api(claudeRuns, { paymentMethod: "prepaid" }),
        /Add prepaid credits/,
      );
      assert.equal((await store.list("run")).length, 0);
      assert.equal(await balance(), 500000);
      await store.query(
        "UPDATE lux_prepaid_accounts SET available_usd_micros=10000000 WHERE owner=$1",
        [store.owner],
      );
      const ready = await (
        await api(claudeCheck, { paymentMethod: "prepaid" })
      ).json();
      assert.equal(ready.ready, true, JSON.stringify(ready.checks));
      assert.equal(check(ready, "Anthropic access").status, "pass");
      assert.equal(check(ready, "Credits").status, "pass");
      const creditRun = await (
        await api(claudeRuns, { paymentMethod: "prepaid" })
      ).json();
      assert.equal(creditRun.billing.mode, "prepaid");
      assert.equal(creditRun.billing.usageVersion, 3);
      assert.equal(creditRun.billing.markupPercent, 30);
      assert.equal(creditRun.prepaidBudgetCents, 100);
      assert.equal(creditRun.execution, "openai_hosted");
      assert.equal(creditRun.providerKeyId, undefined);
      assert.equal(await balance(), 9000000);
      const hold = (
        await store.query(
          "SELECT reserved_usd_micros FROM lux_prepaid_reservations WHERE run_id=$1",
          [creditRun.id],
        )
      ).rows[0];
      assert.equal(Number(hold.reserved_usd_micros), 1000000);
      // Only Lux's key reached Anthropic, and the session budget leaves room
      // for the markup: $1.00 holds $0.76 of provider spending.
      assert.deepEqual([...anthropicKeys], ["sk-ant-lux-service"]);
      const creditProvider = await accountProvider(
        store,
        false,
        await store.get("run", creditRun.id),
      );
      assert(creditProvider instanceof AnthropicAgentsAPI);
      assert.equal(creditProvider.budgetCents, 76);
      assert.equal(creditProvider.anthropic.apiKey, "sk-ant-lux-service");
      // The platform-wide daily limit counts held credit before a start.
      process.env.LUX_HOSTED_DAILY_LIMIT_CENTS = "150";
      const second = await claudeAgent("https://second.example.com");
      await assert.rejects(
        () => api(`/agents/${second.id}/runs`, { paymentMethod: "prepaid" }),
        /today's limit/,
      );
      assert.equal(await balance(), 9000000);
      assert.equal((await store.list("run")).length, 1);
      delete process.env.LUX_HOSTED_DAILY_LIMIT_CENTS;
      // Settle $0.50 of provider usage: charge $0.65 and return $0.35.
      const run = await store.get("run", creditRun.id);
      const attempt = randomUUID();
      await store.query(
        "INSERT INTO lux_sessions(session_id,owner,run_id,phase,closed) VALUES('sesn_credit',$1,$2,'explore',true)",
        [store.owner, run.id],
      );
      await recordModelUsage(
        store,
        run,
        attempt,
        "sesn_credit",
        "__session__",
        "idle",
        {
          input_tokens: 250000,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 0,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 250000,
        },
      );
      await store.query(
        "UPDATE lux_reservations SET settled_at=now(),charged_minutes=1 WHERE run_id=$1",
        [run.id],
      );
      const finished = await store.update("run", run.id, {
        state: "completed",
        completedAt: new Date().toISOString(),
      });
      await settlePrepaid(store, finished);
      await settlePrepaid(store, finished);
      const receipt = (
        await store.query(
          "SELECT charged_usd_micros,uncovered_usd_micros,settled_at FROM lux_prepaid_reservations WHERE run_id=$1",
          [run.id],
        )
      ).rows[0];
      assert(receipt.settled_at);
      assert.equal(Number(receipt.charged_usd_micros), 650000);
      assert.equal(Number(receipt.uncovered_usd_micros), 0);
      assert.equal(await balance(), 9350000);
      const usageEvents = (
        await store.query(
          "SELECT event FROM lux_metronome_usage_events WHERE run_id=$1",
          [run.id],
        )
      ).rows;
      assert.equal(usageEvents.length, 1);
      assert.equal(usageEvents[0].event.properties.charged_usd_micros, 650000);
      const credits = await (
        await api("/account/billing", undefined, "GET")
      ).json();
      assert.equal(credits.enabled, true);
      assert.equal(credits.availableUsdMicros, 9350000);
      delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
      process.env.LUX_BILLING_MODE = "";
      const history = await (
        await api("/account/billing", undefined, "GET")
      ).json();
      assert.equal(history.enabled, false);
      assert.equal(history.availableUsdMicros, 9350000);
      await assert.rejects(
        hostedAPI(
          new Request("https://lux.test/api/account/billing/checkout", {
            method: "POST",
            headers: {
              origin: "https://lux.test",
              "x-lux-csrf": csrf(store.owner),
              "content-type": "application/json",
            },
            body: JSON.stringify({ amountCents: 100 }),
          }),
          store.owner,
          undefined,
          store,
        ),
        /credits are unavailable/i,
      );
      const ownKeyRun = await (
        await api(runPath, { paymentMethod: "customer_key" })
      ).json();
      assert.equal(ownKeyRun.billing.mode, "customer_key");
      assert.equal(ownKeyRun.execution, "openai_hosted");
      assert.equal(
        (
          await store.query(
            "SELECT count(*)::int AS count FROM lux_jobs WHERE owner=$1",
            [store.owner],
          )
        ).rows[0].count,
        0,
      );
      const allocation = (
        await store.query(
          "SELECT worker_region,worker_nanos_per_second,worker_estimated_usd_micros FROM lux_reservations WHERE owner=$1 AND run_id=$2",
          [store.owner, ownKeyRun.id],
        )
      ).rows[0];
      assert.equal(allocation.worker_region, "openai");
      assert.equal(Number(allocation.worker_nanos_per_second), 0);
      assert.equal(Number(allocation.worker_estimated_usd_micros), 0);
      assert.equal(
        (await accountProvider(store, false, ownKeyRun)).constructor,
        AgentsAPI,
      );
      assert.equal(
        (
          await store.query(
            "SELECT * FROM lux_prepaid_reservations WHERE run_id=$1",
            [ownKeyRun.id],
          )
        ).rowCount,
        0,
      );
      await mkdir("test-results/payment-choice", { recursive: true });
      await writeFile(
        "test-results/payment-choice/receipt.json",
        JSON.stringify(
          {
            passed: true,
            ownKeyWorksRegardlessOfRetiredBillingMode: true,
            ownKeyStartsWithManagedApi: true,
            ownKeyExecution: ownKeyRun.execution,
            luxPaidWorkers: 0,
            luxWorkerCostMicros: Number(allocation.worker_estimated_usd_micros),
            creditsOffWithoutLuxKey: true,
            openaiCreditStartsBlocked: true,
            localWorkerCreditStartsBlocked: true,
            shortBalanceHoldsNothing: true,
            creditRunKeys: [...anthropicKeys],
            creditHoldMicros: Number(hold.reserved_usd_micros),
            providerBudgetCents: creditProvider.budgetCents,
            dailyLimitBlocksStart: true,
            settledChargeMicros: Number(receipt.charged_usd_micros),
            balanceAfterSettlementMicros: 9350000,
            automaticFallback: false,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      for (const name of Object.keys(process.env))
        if (!(name in previous)) delete process.env[name];
      Object.assign(process.env, previous);
    }
  },
);
