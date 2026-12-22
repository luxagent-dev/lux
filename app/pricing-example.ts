import { modelRates } from "../src/models.ts";
import {
  ANTHROPIC_SESSION_HOUR_MICROS,
  HOSTED_MARKUP_PERCENT,
} from "../src/pricing.ts";

export const withMarkup = (dollars: number) =>
  (dollars * (100 + HOSTED_MARKUP_PERCENT)) / 100;
export const usd = (dollars: number) =>
  `$${(Math.round(dollars * 100 + 1e-6) / 100).toFixed(2)}`;

// A typical short test, used to show what the markup means in dollars.
// Lux credits run Claude models, so the example uses one.
export const EXAMPLE = {
  model: "claude-sonnet-5-5",
  inputTokens: 50000,
  outputTokens: 10000,
  sandboxMinutes: 15,
} as const;

// What the example costs in dollars, before any markup.
export function exampleCost(now: number) {
  const model = modelRates(EXAMPLE.model, now);
  return {
    tokens:
      (EXAMPLE.inputTokens * model.input +
        EXAMPLE.outputTokens * model.output) /
      1e12,
    browser:
      (ANTHROPIC_SESSION_HOUR_MICROS * EXAMPLE.sandboxMinutes) / 60 / 1e6,
  };
}
