// Published pricing facts. Billing, admission and the public pricing page read
// these, so the page cannot drift from what Lux charges.
export const HOSTED_MARKUP_PERCENT = 30;
export const CREDIT_PURCHASE_CENTS = { min: 100, max: 50000 } as const;
export const DEFAULT_ACCOUNT_LIMITS = {
  concurrentRuns: 2,
  monthlyCents: 10000,
} as const;
// Shared by every account. Change them in /admin.
export const DEFAULT_PLATFORM_LIMITS = {
  concurrentRuns: 5,
  monthlyCents: 100000,
  dailyCreditCents: 5000,
} as const;
// OpenAI's hosted container: $0.03 per started 20-minute block.
export const OPENAI_CONTAINER_BLOCK = { micros: 30000, ms: 1200000 } as const;
// Anthropic's managed agent sandbox: $0.08 per active session hour.
export const ANTHROPIC_SESSION_HOUR_MICROS = 80000;
export const centsText = (cents: number) => `$${(cents / 100).toFixed(2)}`;
// For amounts that can pass a thousand dollars.
export const moneyText = (cents: number) =>
  (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
