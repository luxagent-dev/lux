// Failure cases: repeated setup creates more paid catalog records, a rate has
// the wrong currency or scale, or a missing page hides an existing record.
import test from "node:test";
import assert from "node:assert/strict";
import { configureBilling } from "../scripts/configure-billing.ts";

test("billing setup creates one usage metric and reuses its exact rate", async (t) => {
  const oldToken = process.env.METRONOME_API_TOKEN,
    oldRate = process.env.LUX_METRONOME_RATE_CARD_ID;
  process.env.STRIPE_SECRET_KEY = "test";
  process.env.APP_ORIGIN = "https://lux.test";
  process.env.METRONOME_API_TOKEN = "test";
  process.env.LUX_METRONOME_RATE_CARD_ID = "rate_test";
  let metric: any, product: any, rate: any;
  let creates = 0;
  let events = ["checkout.session.completed"];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input, init),
        path = new URL(req.url).pathname;
      if (path === "/v1/webhook_endpoints")
        return Response.json({
          data: [
            {
              id: "we_test",
              url: "https://lux.test/api/billing/stripe-webhook",
              enabled_events: events,
            },
          ],
        });
      if (path === "/v1/webhook_endpoints/we_test") {
        events = [...new URLSearchParams(await req.text()).values()];
        return Response.json({ id: "we_test" });
      }
      if (path === "/v1/billable-metrics")
        return Response.json({ data: metric ? [metric] : [] });
      if (path === "/v1/billable-metrics/create") {
        creates++;
        metric = { id: "metric_test", ...(await req.json()) };
        return Response.json({ data: { id: metric.id } });
      }
      if (path === "/v1/contract-pricing/products/list")
        return Response.json({ data: product ? [product] : [] });
      if (path === "/v1/contract-pricing/products/create") {
        creates++;
        product = { id: "product_test", current: await req.json() };
        return Response.json({ data: { id: product.id } });
      }
      if (path === "/v1/contract-pricing/rate-cards/getRates")
        return Response.json({
          data: rate ? [{ product_id: product.id, rate }] : [],
        });
      if (path === "/v1/contract-pricing/rate-cards/addRate") {
        creates++;
        const body = await req.json();
        assert.equal(body.price, 0.0001);
        rate = { rate_type: "FLAT", price: body.price };
        return Response.json({ data: rate });
      }
      throw new Error(`Unexpected billing setup request ${path}`);
    },
  );
  try {
    await configureBilling();
    await configureBilling();
    assert.equal(creates, 3);
    assert(
      events.includes("charge.refunded") &&
        events.includes("charge.dispute.created"),
    );
    assert.equal(metric.aggregation_key, "charged_usd_micros");
    assert.equal(product.current.billable_metric_id, metric.id);
  } finally {
    if (oldToken === undefined) delete process.env.METRONOME_API_TOKEN;
    else process.env.METRONOME_API_TOKEN = oldToken;
    if (oldRate === undefined) delete process.env.LUX_METRONOME_RATE_CARD_ID;
    else process.env.LUX_METRONOME_RATE_CARD_ID = oldRate;
  }
});
