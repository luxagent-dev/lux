import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { accountProvider } from "../src/account-openai.ts";
import { agentSchema, projectSchema, MODEL } from "../src/domain.ts";
import { customerInputSchemas } from "../src/customer-inputs.ts";

// Failure paths: implicit key fallback, wrong payer, missing card/key/credits,
// leaked keys, invalid method, changed run payer, and a duplicate reservation.
test(
  "payment choice admits only the selected payer through the hosted API",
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
        /Add a card/,
      );
      card = true;
      await assert.rejects(
        () => api(runPath, { paymentMethod: "customer_key" }),
        { code: "openai_key_required" },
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
      const ownCheck = await (
        await api(checkPath, { paymentMethod: "customer_key" })
      ).json();
      assert(
        !ownCheck.checks.some(
          (x: { label: string }) => x.label === "Prepaid credits",
        ),
      );
      const own = await (
        await api(runPath, { paymentMethod: "customer_key" })
      ).json();
      assert.equal(own.billing.mode, "customer_key");
      assert.equal(own.billing.markupPercent, 0);
      assert.equal(own.snapshot.agent.maxCostCents, 100);
      assert.equal(
        (await accountProvider(store, false, own)).client.apiKey,
        "sk-customer-payment-test",
      );
      assert.equal(
        (
          await store.query(
            "SELECT 1 FROM lux_prepaid_reservations WHERE run_id=$1",
            [own.id],
          )
        ).rowCount,
        0,
      );
      await assert.rejects(
        () => api("/account/openai-key", {}, "DELETE"),
        /Stop all runs/,
      );
      await store.update("run", own.id, { state: "stopped" });
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        own.id,
      ]);
      await store.query(
        "UPDATE lux_prepaid_accounts SET available_usd_micros=1000000 WHERE owner=$1",
        [store.owner],
      );
      card = false;
      await assert.rejects(() => api(runPath), /Add a card/);
      card = true;
      const credits = await (await api(runPath)).json();
      assert.equal(credits.billing.mode, "prepaid");
      assert.equal(credits.billing.budgetIncludesMarkup, true);
      assert.equal(
        (await accountProvider(store, false, credits)).client.apiKey,
        "sk-platform-payment-test",
      );
      assert.equal(
        (
          await store.query(
            "SELECT reserved_usd_micros FROM lux_prepaid_reservations WHERE run_id=$1",
            [credits.id],
          )
        ).rows[0].reserved_usd_micros,
        "1000000",
      );
      await store.update("run", credits.id, { state: "stopped" });
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        credits.id,
      ]);
      await assert.rejects(() => api(runPath), /Add prepaid credits/);
      const zeroCheck = await (await api(checkPath)).json();
      assert.equal(
        zeroCheck.checks.find(
          (x: { label: string }) => x.label === "Prepaid credits",
        ).status,
        "fail",
      );
      assert.equal(
        (await accountProvider(store, false, own)).client.apiKey,
        "sk-customer-payment-test",
      );
      const ownAgain = await (
        await api(runPath, { paymentMethod: "customer_key" })
      ).json();
      assert.equal(ownAgain.billing.mode, "customer_key");
      await writeFile(
        "/tmp/lux-payment-choice-e2e.json",
        JSON.stringify(
          {
            passed: true,
            ownRun: own.id,
            creditRun: credits.id,
            ownAtZeroCredits: ownAgain.id,
            creditReservationMicros: 1000000,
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
