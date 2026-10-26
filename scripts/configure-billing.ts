import { stripe } from "../src/billing.ts";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

// Run only during an authorized production release. Existing catalog objects
// are reused; a lost create response stops the release before another attempt.
export async function configureBilling() {
  assert(
    process.env.METRONOME_API_TOKEN && process.env.LUX_METRONOME_RATE_CARD_ID,
    "Billing configuration is missing.",
  );
  async function request(path: string, body?: unknown) {
    const response = await fetch(`https://api.metronome.com${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${process.env.METRONOME_API_TOKEN}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    assert(
      response.ok,
      `Billing configuration ${path} failed (${response.status}).`,
    );
    return response.json();
  }
  async function list(path: string, body?: unknown) {
    const records: any[] = [];
    let next: string | undefined;
    for (let page = 0; page < 10; page++) {
      const response = await request(
        `${path}${path.includes("?") ? "&" : "?"}limit=100${next ? `&next_page=${encodeURIComponent(next)}` : ""}`,
        body,
      );
      records.push(...response.data);
      next = response.next_page;
      if (!next) return records;
    }
    throw new Error(
      "Billing catalog page limit reached. No object was created.",
    );
  }
  const name = "Lux funded usage v2";
  let metric = (await list("/v1/billable-metrics")).find(
    (item) => item.name === name,
  );
  if (!metric)
    metric = (
      await request("/v1/billable-metrics/create", {
        name,
        aggregation_type: "SUM",
        aggregation_key: "charged_usd_micros",
        event_type_filter: { in_values: ["lux-usage-v2"] },
        property_filters: [{ name: "charged_usd_micros", exists: true }],
      })
    ).data;
  assert(metric.id, "The usage metric has no ID.");
  let product = (await list("/v1/contract-pricing/products/list", {})).find(
    (item) => item.current?.name === name,
  );
  if (!product)
    product = (
      await request("/v1/contract-pricing/products/create", {
        name,
        type: "USAGE",
        billable_metric_id: metric.id,
      })
    ).data;
  assert(product.id, "The usage product has no ID.");
  const body = {
    rate_card_id: process.env.LUX_METRONOME_RATE_CARD_ID,
    at: new Date().toISOString(),
    selectors: [{ product_id: product.id }],
  };
  let rate = (
    await list("/v1/contract-pricing/rate-cards/getRates", body)
  ).find((item) => item.product_id === product.id)?.rate;
  if (!rate)
    rate = (
      await request("/v1/contract-pricing/rate-cards/addRate", {
        rate_card_id: process.env.LUX_METRONOME_RATE_CARD_ID,
        product_id: product.id,
        rate_type: "FLAT",
        entitled: true,
        starting_at: new Date(
          Math.floor(Date.now() / 3600000) * 3600000,
        ).toISOString(),
        price: 0.0001,
        commit_rate: { rate_type: "FLAT", price: 0.0001 },
      })
    ).data;
  assert.equal(rate.rate_type, "FLAT");
  assert.equal(rate.price, 0.0001);
  const expected = `${process.env.APP_ORIGIN}/api/billing/stripe-webhook`;
  const endpoints = await stripe<{
    data: { id: string; url: string; enabled_events: string[] }[];
  }>("webhook_endpoints?limit=100");
  const endpoint = endpoints.data.find((item) => item.url === expected);
  assert(endpoint, "The production billing webhook is missing.");
  const required = [
    "checkout.session.completed",
    "checkout.session.async_payment_succeeded",
    "charge.refunded",
    "charge.dispute.created",
  ];
  if (
    !endpoint.enabled_events.includes("*") &&
    required.some((type) => !endpoint.enabled_events.includes(type))
  ) {
    const events = [...new Set([...endpoint.enabled_events, ...required])];
    await stripe(
      `webhook_endpoints/${encodeURIComponent(endpoint.id)}`,
      new URLSearchParams(
        events.map((type, index) => [`enabled_events[${index}]`, type]),
      ),
    );
  }
  console.log(
    JSON.stringify({
      billingUsageVersion: 2,
      metricId: metric.id,
      productId: product.id,
      centsPerUsdMicro: rate.price,
    }),
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await configureBilling();
