import { modelRates } from "../src/models.ts";
import {
  ANTHROPIC_SESSION_HOUR_MICROS,
  HOSTED_MARKUP_PERCENT,
} from "../src/pricing.ts";

/** What Lux credits are charged for a provider cost, both in USD micros. */
export const creditMicros = (micros: number) =>
  Math.ceil((micros * (100 + HOSTED_MARKUP_PERCENT)) / 100);
/** Exact dollars: at least two decimals, and more where a price has them. */
export const usd = (micros: number) =>
  `$${(micros / 1e6).toFixed(6).replace(/(\.\d\d\d*?)0+$/, "$1")}`;

/** What an hour of active test browser costs with Lux credits. */
export const BROWSER_HOUR = usd(creditMicros(ANTHROPIC_SESSION_HOUR_MICROS));

// A typical short test. Lux credits run Claude models, so it uses one.
export const EXAMPLE = {
  model: "claude-sonnet-5-5",
  inputTokens: 50000,
  outputTokens: 10000,
  sandboxMinutes: 15,
} as const;

// What the example is charged with Lux credits, to the nearest cent.
export function exampleCost(now: number) {
  const model = modelRates(EXAMPLE.model, now);
  const micros = creditMicros(
    (EXAMPLE.inputTokens * model.input + EXAMPLE.outputTokens * model.output) /
      1e6 +
      (ANTHROPIC_SESSION_HOUR_MICROS * EXAMPLE.sandboxMinutes) / 60,
  );
  return `about $${(micros / 1e6).toFixed(2)}`;
}
