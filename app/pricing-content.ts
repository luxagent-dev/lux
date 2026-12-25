import { MODEL_IDS, MODELS, modelProvider, modelRates } from "../src/models.ts";
import { DEFAULT_ACCOUNT_LIMITS } from "../src/pricing.ts";
import {
  BROWSER_HOUR,
  creditMicros,
  EXAMPLE,
  exampleCost,
  usd,
} from "./pricing-example.ts";

// Buying credits takes the card fee off the payment (createCheckout in
// src/billing.ts), so every page that sells credits says so.
export const CREDIT_FEE =
  "The card processing fee comes out of your payment, and the rest becomes credits.";

// Someone can buy more credits than they can spend in a month, so they must
// see the limit first. The dashboard shows the workspace's own limit instead.
export const NEW_ACCOUNT_LIMIT = `A new account can spend up to $${(DEFAULT_ACCOUNT_LIMITS.monthlyCents / 100).toLocaleString("en-US")} a month.`;

// The prices behind "See all prices" on the homepage: what Lux credits are
// charged for each model they can run.
export function creditPrices(now: number) {
  return {
    example: `A short test that uses ${EXAMPLE.inputTokens.toLocaleString("en-US")} input tokens, ${EXAMPLE.outputTokens.toLocaleString("en-US")} output tokens, and ${EXAMPLE.sandboxMinutes} minutes of browser time on ${MODELS[EXAMPLE.model].name} costs ${exampleCost(now)}. Longer tests cost more.`,
    fee: CREDIT_FEE,
    text: "Claude models with Lux credits, for 1M tokens:",
    models: MODEL_IDS.filter((id) => modelProvider(id) === "anthropic")
      .map((id) => ({
        name: MODELS[id].name.replace("Claude ", ""),
        rate: modelRates(id, now),
      }))
      .sort(
        (a, b) => a.rate.input - b.rate.input || a.rate.output - b.rate.output,
      )
      .map(({ name, rate }) => ({
        name,
        input: usd(creditMicros(rate.input)),
        cached: usd(creditMicros(rate.cached)),
        output: usd(creditMicros(rate.output)),
      })),
    browser: `The test browser costs ${BROWSER_HOUR} for each hour it is active.`,
    cached:
      "Tests can save input and use it again. Saving it costs 1.25 times the input price for 5 minutes, or 2 times for an hour. Using it again costs the cached input price.",
  };
}
