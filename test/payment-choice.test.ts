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
import { customerInputSchemas } from "../src/customer-inputs.ts";

// Failure paths: implicit key fallback, wrong payer, missing card/key/credits,
// leaked keys, invalid method, changed run payer, and a duplicate reservation.
test(
  "prepaid starts stop before reservation and customer-key starts use managed agents",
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
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url.includes("api.stripe.com"))
          return Response.json({
            data: card ? [{ id: "pm_test", type: "card" }] : [],
          });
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
      for (const cardPresent of [false, true]) {
        card = cardPresent;
        await assert.rejects(
          () => api(runPath, { paymentMethod: "prepaid" }),
          /prepaid.*unavailable|spending limit/i,
        );
      }
      for (const scheduled of [false, true]) {
        await assert.rejects(
          enqueue(store, agent.id, scheduled, undefined, undefined, "prepaid"),
          /prepaid.*unavailable|spending limit/i,
        );
        await assert.rejects(
          new Runner(store).startRun(
            agent.id,
            scheduled,
            undefined,
            undefined,
            "prepaid",
          ),
          /prepaid.*unavailable|spending limit/i,
        );
      }
      const check = await (await api(checkPath)).json();
      assert.equal(check.ready, true);
      assert.equal((await store.list("run")).length, 0);
      assert.equal(
        (
          await store.query("SELECT * FROM lux_jobs WHERE owner=$1", [
            store.owner,
          ])
        ).rowCount,
        0,
      );
      assert.equal(
        (
          await store.query(
            "SELECT * FROM lux_prepaid_reservations WHERE owner=$1",
            [store.owner],
          )
        ).rowCount,
        0,
      );
      assert.equal(
        Number(
          (
            await store.query(
              "SELECT available_usd_micros FROM lux_prepaid_accounts WHERE owner=$1",
              [store.owner],
            )
          ).rows[0].available_usd_micros,
        ),
        1000000,
      );
      process.env.LUX_BILLING_MODE = "";
      const history = await (
        await api("/account/billing", undefined, "GET")
      ).json();
      assert.equal(history.enabled, false);
      assert.equal(history.availableUsdMicros, 1000000);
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
        /removed/,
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
            "SELECT * FROM lux_prepaid_reservations WHERE owner=$1",
            [store.owner],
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
            prepaidStartsBlocked: true,
            scheduledStartsBlocked: true,
            creditReservationMicros: 0,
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
