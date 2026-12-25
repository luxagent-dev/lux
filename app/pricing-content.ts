import {
  DEFAULT_MODEL,
  MODEL_IDS,
  MODELS,
  modelProvider,
  modelRates,
} from "../src/models.ts";
import {
  CREDIT_PURCHASE_CENTS,
  DEFAULT_ACCOUNT_LIMITS,
  HOSTED_MARKUP_PERCENT,
} from "../src/pricing.ts";
import {
  COST_LIMIT_FIELD,
  COST_LIMIT_OVERAGE,
  TIME_LIMIT_FIELD,
} from "../src/run-cost-copy.ts";
import { DEFAULT_TEST } from "../src/test-defaults.ts";
import { EXAMPLE, exampleCost, usd, withMarkup } from "./pricing-example.ts";
import type { Rate } from "./homepage/reading/pricing-rates.tsx";

// The words and numbers of the pricing page. The page and its Markdown version
// are both made from these, so they can't disagree. `code` marks a command.
const whole = (cents: number) => `$${(cents / 100).toLocaleString("en-US")}`;
const MIN = whole(CREDIT_PURCHASE_CENTS.min);
const MAX = whole(CREDIT_PURCHASE_CENTS.max);
const OWN_KEY =
  "Use your own OpenAI, Anthropic, or Google key. Your provider bills you directly.";

// The search and link-preview description of the pricing page.
export const pricingSummary = `Use your own OpenAI, Anthropic, or Google key with no markup, or buy Lux credits from ${MIN} to ${MAX} to run Claude models at usage plus ${HOSTED_MARKUP_PERCENT}%.`;

export const plans = [
  {
    id: "hosted",
    title: "Hosted",
    where: "luxagent.dev",
    price: "No markup with your key",
    points: [
      OWN_KEY,
      `No key? Buy Lux credits from ${MIN} to ${MAX} and run Claude models. Credits pay usage + ${HOSTED_MARKUP_PERCENT}%.`,
      `Run up to ${DEFAULT_ACCOUNT_LIMITS.concurrentRuns} tests at once and spend up to ${whole(DEFAULT_ACCOUNT_LIMITS.monthlyCents)} a month.`,
    ],
    action: { label: "Create an account", href: "/sign-up" },
  },
  {
    id: "self-hosted",
    title: "Self-hosted",
    where: "Your computer or servers",
    price: "No markup",
    points: [
      OWN_KEY,
      "Run the full app with Podman, or use the `lux` command line tool without an account.",
      "You set your own test limits.",
    ],
    action: { label: "Ask about self-hosting", href: "/support" },
  },
];

// What a typical short test costs with your own key and with Lux credits.
export function pricingExample(now: number) {
  const { tokens, browser } = exampleCost(now);
  const row = (name: string, cost: number) => ({
    name,
    key: usd(cost),
    credits: usd(withMarkup(cost)),
  });
  return {
    title: "Example",
    text: `A test on ${MODELS[EXAMPLE.model].name} uses ${EXAMPLE.inputTokens.toLocaleString("en-US")} input tokens and ${EXAMPLE.outputTokens.toLocaleString("en-US")} output tokens, and its browser runs for ${EXAMPLE.sandboxMinutes} minutes.`,
    rows: [
      row("Model tokens", tokens),
      row("Test browser", browser),
      row("Total", tokens + browser),
    ],
  };
}

export const pricingRates = (now: number): Rate[] =>
  MODEL_IDS.map((id) => {
    const rate = modelRates(id, now);
    return {
      id,
      name: MODELS[id].name,
      provider: modelProvider(id),
      input: rate.input / 1e6,
      output: rate.output / 1e6,
      isDefault: id === DEFAULT_MODEL,
    };
  });

export const limits: {
  title: string;
  questions: {
    question: string;
    answer: string;
    fields?: [name: string, value: string][];
  }[];
} = {
  title: "Limits and charges",
  questions: [
    {
      question: "How do I control what a test costs?",
      answer: `Each test has a time limit and a cost limit. You can change both. Lux stops the test when it reaches either one. ${COST_LIMIT_OVERAGE} Set them when you create or edit an agent.`,
      fields: [
        [TIME_LIMIT_FIELD, String(DEFAULT_TEST.maxMinutes)],
        [COST_LIMIT_FIELD, (DEFAULT_TEST.maxCostCents / 100).toFixed(2)],
      ],
    },
    {
      question: "What counts as usage?",
      answer: `With Lux credits, everything Anthropic bills us to run your test, plus ${HOSTED_MARKUP_PERCENT}%. That's model tokens and browser time, for tests, draft fixes, and fix checks. With your own key, your provider bills you and Lux adds nothing.`,
    },
    {
      question: "Does stopping a test refund it?",
      answer: "No. Work already done is charged.",
    },
  ],
};
