// Failures: the credits page waits for Stripe's payment answer before it asks
// about the saved card; a paid purchase is not credited, or is credited twice;
// the balance is the one from before the payment; an expired purchase stays
// pending; an outage is hidden, or is left as an unhandled failure.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { billingStatus } from "../src/billing.ts";
import { PostgresStore } from "../src/postgres.ts";
import { pageFixture, person } from "./page-fixture.ts";
import { queryWaits } from "./query-waits.ts";

test("the credits page asks Stripe for both answers together", async (t) => {
  const f = await pageFixture();
  t.mock.method(console, "error", () => {});
  Object.assign(process.env, {
    LUX_HOSTED_ANTHROPIC_API_KEY: "sk-ant-lux-test",
    STRIPE_SECRET_KEY: "sk_test_billing",
    STRIPE_WEBHOOK_SECRET: "whsec_test",
    METRONOME_API_TOKEN: "metro_test",
    LUX_METRONOME_RATE_CARD_ID: randomUUID(),
    LUX_METRONOME_DELIVERY_METHOD_ID: randomUUID(),
    LUX_METRONOME_CREDIT_PRODUCT_ID: randomUUID(),
    LUX_STRIPE_CREDIT_PRODUCT_ID: "prod_test",
  });
  const unhandled: unknown[] = [];
  const note = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", note);
  let open = 0,
    most = 0,
    down = "",
    payment = { status: "open", payment_status: "unpaid" };
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "api.stripe.com");
    asked.push(url.pathname);
    const session = url.pathname.includes("/sessions/");
    most = Math.max(most, ++open);
    await new Promise((done) => setTimeout(done, session ? 100 : 50));
    open--;
    if (down && url.pathname.includes(down))
      return new Response("{}", { status: 500 });
    return Response.json(
      session ? { id: "cs_1", ...payment } : { data: [{ type: "card" }] },
    );
  });
  const account = async (session = false) => {
    const store = new PostgresStore(person(), f.pool);
    await store.query(
      "INSERT INTO lux_prepaid_accounts(owner,stripe_customer_id,available_usd_micros) VALUES($1,$2,5000000)",
      [store.owner, `cus_${randomUUID()}`],
    );
    if (session)
      await store.query(
        "INSERT INTO lux_prepaid_purchases(id,owner,amount_cents,stripe_checkout_session_id,state) VALUES($1,$2,1000,$3,'pending')",
        [randomUUID(), store.owner, `cs_${randomUUID()}`],
      );
    return store;
  };
  const read = async (store: PostgresStore) => {
    asked.length = 0;
    most = 0;
    return billingStatus(store);
  };
  try {
    const waiting = await account(true);
    const status = await read(waiting);
    assert.equal(most, 2);
    assert.equal(asked.length, 2);
    assert.equal(status.cardPresent, true);
    assert.equal(status.availableUsdMicros, 5000000);
    assert.equal(status.purchases[0].state, "pending");

    payment = { status: "expired", payment_status: "unpaid" };
    assert.equal((await read(waiting)).purchases![0].state, "failed");
    await read(waiting);
    assert.equal(asked.length, 1);

    // An outage is reported, whichever answer is missing.
    payment = { status: "open", payment_status: "unpaid" };
    for (down of ["/sessions/", "/payment_methods", "/v1/"])
      await assert.rejects(read(await account(true)), { status: 503 });
    down = "";
    await new Promise((done) => setTimeout(done, 150));
    assert.equal(unhandled.length, 0);

    // Someone without an account asks Stripe nothing.
    const nobody = await read(new PostgresStore(person(), f.pool));
    assert.equal(nobody.cardPresent, false);
    assert.equal(nobody.availableUsdMicros, 0);
    assert.equal(asked.length, 0);

    const quiet = await account();
    await read(quiet);
    const { waits } = await queryWaits(t, () => billingStatus(quiet), 20);
    assert.equal(waits, 2);
  } finally {
    process.off("unhandledRejection", note);
    await f.close();
  }
});
