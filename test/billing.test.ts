import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { verifyStripeBillingSignature } from "../src/billing.ts";

const body = Buffer.from('{"type":"checkout.session.completed"}');
const now = 1_800_000_000_000;
const time = String(now / 1000);
const secret = "whsec_test";
const signed = `t=${time},v1=${createHmac("sha256", secret).update(`${time}.`).update(body).digest("hex")}`;

test("Stripe credit webhook requires exact bytes and recent valid signature", () => {
  assert.doesNotThrow(() =>
    verifyStripeBillingSignature(body, signed, secret, now),
  );
  assert.throws(() =>
    verifyStripeBillingSignature(Buffer.from("{}"), signed, secret, now),
  );
  assert.throws(() =>
    verifyStripeBillingSignature(body, signed, secret, now + 301000),
  );
  assert.throws(() => verifyStripeBillingSignature(body, null, secret, now));
});

test(
  "paid Checkout grants credits once after Metronome confirms the commit",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const { Pool } = await import("pg");
    const { randomUUID } = await import("node:crypto");
    const { migrate } = await import("../scripts/migrate.ts");
    const { database, PostgresStore } = await import("../src/postgres.ts");
    const { billingStatus, createCheckout, handleStripeBillingWebhook } =
      await import("../src/billing.ts");
    const schema = `billing_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({
      connectionString: process.env.LUX_TEST_DATABASE_URL,
    });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const env = new Map<string, string | undefined>();
    for (const [name, value] of Object.entries({
      DATABASE_URL: url.toString(),
      LUX_BILLING_MODE: "prepaid",
      APP_ORIGIN: "https://lux.example",
      STRIPE_SECRET_KEY: "sk_test_billing",
      STRIPE_WEBHOOK_SECRET: secret,
      METRONOME_API_TOKEN: "metro_test",
      LUX_METRONOME_RATE_CARD_ID: "11111111-1111-4111-8111-111111111111",
      LUX_METRONOME_DELIVERY_METHOD_ID: "22222222-2222-4222-8222-222222222222",
      LUX_METRONOME_CREDIT_PRODUCT_ID: "33333333-3333-4333-8333-333333333333",
      LUX_STRIPE_CREDIT_PRODUCT_ID: "prod_test",
    })) {
      env.set(name, process.env[name]);
      process.env[name] = value;
    }
    const customerId = "44444444-4444-4444-8444-444444444444";
    const contractId = "55555555-5555-4555-8555-555555555555";
    const commitId = "66666666-6666-4666-8666-666666666666";
    let paid = false;
    let card = false;
    let commit: any;
    let edits = 0;
    const session = () => ({
      id: "cs_test_billing",
      payment_intent: "pi_test_billing",
      url: "https://checkout.stripe.com/test",
      status: paid ? "complete" : "open",
      payment_status: paid ? "paid" : "unpaid",
      customer: "cus_test_billing",
      amount_total: 100,
      currency: "usd",
      metadata: { owner: "clerk:billing-test", purchase_id: purchaseId },
    });
    let purchaseId = "";
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        const body = request.method === "POST" ? await request.text() : "";
        if (path === "/v1/customers/cus_test_billing/payment_methods") {
          assert.equal(new URL(request.url).searchParams.get("type"), "card");
          return Response.json({
            data: card ? [{ id: "pm_card", type: "card" }] : [],
          });
        }
        if (path === "/v1/customers" && request.url.includes("stripe.com"))
          return Response.json({ id: "cus_test_billing" });
        if (path === "/v1/customers" && request.method === "GET")
          return Response.json({ data: [] });
        if (path === "/v1/customers") {
          const config =
            JSON.parse(body).customer_billing_provider_configurations[0];
          assert.equal(config.delivery_method, undefined);
          assert.equal(
            config.delivery_method_id,
            process.env.LUX_METRONOME_DELIVERY_METHOD_ID,
          );
          return Response.json({ data: { id: customerId } });
        }
        if (path === "/v2/contracts/list") return Response.json({ data: [] });
        if (path === "/v1/contracts/create") {
          assert.equal(
            new Date(JSON.parse(body).starting_at).getUTCMinutes(),
            0,
          );
          return Response.json({ data: { id: contractId } });
        }
        if (path === "/v1/checkout/sessions" && request.method === "POST") {
          const form = new URLSearchParams(body);
          assert.equal(form.get("payment_method_types[0]"), "card");
          assert.equal(
            form.get("payment_intent_data[setup_future_usage]"),
            "on_session",
          );
          purchaseId = form.get("metadata[purchase_id]")!;
          return Response.json(session());
        }
        if (path === "/v1/checkout/sessions/cs_test_billing")
          return Response.json(session());
        if (path === "/v1/payment_intents/pi_test_billing")
          return Response.json({
            id: "pi_test_billing",
            latest_charge: {
              paid: true,
              balance_transaction: {
                id: "txn_test",
                currency: "usd",
                amount: 100,
                fee: 33,
                net: 67,
              },
            },
          });
        if (path === "/v2/contracts/get")
          return Response.json({ data: { commits: commit ? [commit] : [] } });
        if (path === "/v2/contracts/edit") {
          edits++;
          const input = JSON.parse(body);
          commit = {
            id: commitId,
            name: input.add_commits[0].name,
            type: "PREPAID",
            product: { id: process.env.LUX_METRONOME_CREDIT_PRODUCT_ID },
            access_schedule: input.add_commits[0].access_schedule,
          };
          return Response.json({ data: { id: contractId } });
        }
        throw new Error(
          `Unexpected billing request: ${request.method} ${path}`,
        );
      },
    );
    const pool = database();
    try {
      await migrate(pool);
      const store = new PostgresStore("clerk:billing-test", pool);
      const first = await createCheckout(store, { amountCents: 100 });
      const repeated = await createCheckout(store, { amountCents: 100 });
      assert.equal(repeated.url, first.url);
      assert.equal((await billingStatus(store)).availableUsdMicros, 0);
      assert.equal((await billingStatus(store)).cardPresent, false);
      paid = true;
      card = true;
      delete process.env.LUX_BILLING_MODE;
      const event = Buffer.from(
        JSON.stringify({
          type: "checkout.session.completed",
          data: { object: session() },
        }),
      );
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.`).update(event).digest("hex")}`;
      const webhook = await handleStripeBillingWebhook(
        new Request("https://lux.example/api/billing/stripe-webhook", {
          method: "POST",
          headers: { "stripe-signature": signature },
          body: event,
        }),
      );
      assert.equal(webhook.status, 200);
      process.env.LUX_BILLING_MODE = "prepaid";
      assert.equal((await billingStatus(store)).availableUsdMicros, 670_000);
      assert.equal((await billingStatus(store)).availableUsdMicros, 670_000);
      assert.equal((await billingStatus(store)).cardPresent, true);
      card = false;
      assert.equal((await billingStatus(store)).cardPresent, false);
      assert.equal(edits, 1);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      for (const [name, value] of env) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  },
);
