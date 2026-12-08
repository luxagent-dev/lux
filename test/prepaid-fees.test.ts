// Failure cases: unpaid checkout adds credit, gross payment creates spendable
// funds for fees, a webhook retry credits twice, or missing fees release funds.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID, createHmac } from "node:crypto";
import { Pool } from "pg";
import { mkdir, writeFile } from "node:fs/promises";
import { database, PostgresStore } from "../src/postgres.ts";
import { migrate } from "../scripts/migrate.ts";
import { createCheckout, handleStripeBillingWebhook } from "../src/billing.ts";

test(
  "confirmed payment credits its net amount exactly once",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const schema = `fees_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({
      connectionString: process.env.LUX_TEST_DATABASE_URL,
    });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.toString(),
      LUX_HOSTED_ANTHROPIC_API_KEY: "sk-ant-lux-test",
      APP_ORIGIN: "https://lux.test",
      STRIPE_SECRET_KEY: "test",
      STRIPE_WEBHOOK_SECRET: "test",
      METRONOME_API_TOKEN: "test",
      LUX_STRIPE_CREDIT_PRODUCT_ID: "prod_test",
      LUX_METRONOME_RATE_CARD_ID: randomUUID(),
      LUX_METRONOME_DELIVERY_METHOD_ID: randomUUID(),
      LUX_METRONOME_CREDIT_PRODUCT_ID: randomUUID(),
    });
    const pool = database(),
      store = new PostgresStore(`clerk:user_fees_${randomUUID()}`, pool);
    let checkout: any;
    let grant: any;
    let paid = false;
    let feeKnown = false;
    const contract = randomUUID(),
      customer = randomUUID();
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const req = new Request(input, init),
          path = new URL(req.url).pathname;
        if (path === "/v1/checkout/sessions" && req.method === "POST") {
          const form = new URLSearchParams(await req.text());
          checkout = {
            id: "cs_test",
            url: "https://checkout.stripe.com/test",
            payment_status: "unpaid",
            amount_total: 1000,
            currency: "usd",
            customer: "cus_test",
            metadata: {
              purchase_id: form.get("metadata[purchase_id]"),
              owner: store.owner,
            },
            payment_intent: "pi_test",
          };
          return Response.json(checkout);
        }
        if (path === "/v1/checkout/sessions/cs_test")
          return Response.json({
            ...checkout,
            payment_status: paid ? "paid" : "unpaid",
          });
        if (path === "/v1/payment_intents/pi_test")
          return Response.json({
            id: "pi_test",
            latest_charge: {
              paid: true,
              balance_transaction: feeKnown
                ? {
                    id: "txn_test",
                    currency: "usd",
                    amount: 1000,
                    fee: 59,
                    net: 941,
                  }
                : null,
            },
          });
        if (path === "/v2/contracts/get")
          return Response.json({ data: { commits: grant ? [grant] : [] } });
        if (path === "/v2/contracts/edit") {
          const body = await req.json();
          grant = {
            ...body.add_commits[0],
            id: randomUUID(),
            product: { id: process.env.LUX_METRONOME_CREDIT_PRODUCT_ID },
          };
          return Response.json({ data: { id: contract } });
        }
        throw new Error(`Unexpected request ${req.method} ${path}`);
      },
    );
    try {
      await migrate(pool);
      await store.query(
        "INSERT INTO lux_prepaid_accounts(owner,stripe_customer_id,metronome_customer_id,metronome_contract_id) VALUES($1,'cus_test',$2,$3)",
        [store.owner, customer, contract],
      );
      await createCheckout(store, { amountCents: 1000 });
      const webhook = (
        type = "checkout.session.completed",
        object = checkout,
      ) => {
        const body = JSON.stringify({
            type,
            data: { object },
          }),
          timestamp = Math.floor(Date.now() / 1000);
        return new Request("https://lux.test/api/billing/stripe-webhook", {
          method: "POST",
          headers: {
            "stripe-signature": `t=${timestamp},v1=${createHmac("sha256", "test").update(`${timestamp}.${body}`).digest("hex")}`,
          },
          body,
        });
      };
      await assert.rejects(
        handleStripeBillingWebhook(webhook()),
        /complete|paid/i,
      );
      paid = true;
      await assert.rejects(
        handleStripeBillingWebhook(webhook()),
        /fee|payment|settle/i,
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
        0,
      );
      feeKnown = true;
      await handleStripeBillingWebhook(webhook());
      await handleStripeBillingWebhook(webhook());
      const wallet = (
        await store.query(
          "SELECT available_usd_micros FROM lux_prepaid_accounts WHERE owner=$1",
          [store.owner],
        )
      ).rows[0];
      assert.equal(Number(wallet.available_usd_micros), 9410000);
      assert.equal(grant.access_schedule.schedule_items[0].amount, 941);
      await handleStripeBillingWebhook(
        webhook("charge.refunded", { id: "ch_refund", customer: "cus_test" }),
      );
      assert.equal(
        (
          await store.query(
            "SELECT payment_blocked FROM lux_prepaid_accounts WHERE owner=$1",
            [store.owner],
          )
        ).rows[0].payment_blocked,
        true,
      );
      await mkdir("test-results/prepaid-usage", { recursive: true });
      await writeFile(
        "test-results/prepaid-usage/payment.json",
        JSON.stringify(
          {
            grossCents: 1000,
            processingFeeCents: 59,
            creditedCents: 941,
            repeatedWebhookBalanceMicros: Number(wallet.available_usd_micros),
            refundStopsNewWork: true,
            passed: true,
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
