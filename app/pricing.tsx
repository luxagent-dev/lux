import {
  DEFAULT_MODEL,
  MODEL_IDS,
  MODELS,
  modelProvider,
  modelRates,
} from "../src/models.ts";
import {
  ANTHROPIC_SESSION_HOUR_MICROS,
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
import PricingRates, { type Rate } from "./pricing-rates";
import styles from "./pricing.module.css";

const markup = (dollars: number) =>
  (dollars * (100 + HOSTED_MARKUP_PERCENT)) / 100;
const usd = (dollars: number) =>
  `$${(Math.round(dollars * 100 + 1e-6) / 100).toFixed(2)}`;
const whole = (cents: number) => `$${(cents / 100).toLocaleString("en-US")}`;

// The search and link-preview description of the pricing page.
export const pricingSummary = `Use your own OpenAI, Anthropic, or Google key with no markup, or buy Lux credits from ${whole(CREDIT_PURCHASE_CENTS.min)} to ${whole(CREDIT_PURCHASE_CENTS.max)} to run Claude models at usage plus ${HOSTED_MARKUP_PERCENT}%.`;

// A typical short test, used to show what the markup means in dollars.
// Lux credits run Claude models, so the example uses one.
const EXAMPLE = {
  model: "claude-sonnet-5-5",
  inputTokens: 50000,
  outputTokens: 10000,
  sandboxMinutes: 15,
} as const;

export default function Pricing() {
  const now = Date.now();
  const rates: Rate[] = MODEL_IDS.map((id) => {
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
  const model = modelRates(EXAMPLE.model, now);
  const tokens =
    (EXAMPLE.inputTokens * model.input + EXAMPLE.outputTokens * model.output) /
    1e12;
  const browser =
    (ANTHROPIC_SESSION_HOUR_MICROS * EXAMPLE.sandboxMinutes) / 60 / 1e6;
  const costLimit = (DEFAULT_TEST.maxCostCents / 100).toFixed(2);
  return (
    <>
      <div className={styles.plans}>
        <section className={styles.plan} aria-labelledby="hosted">
          <div>
            <h2 id="hosted">Hosted</h2>
            <p className={styles.muted}>luxagent.dev</p>
          </div>
          <p className={styles.price}>No markup with your key</p>
          <ul>
            <li>
              Use your own OpenAI, Anthropic, or Google key. Your provider bills
              you directly.
            </li>
            <li>
              No key? Buy Lux credits from {whole(CREDIT_PURCHASE_CENTS.min)} to{" "}
              {whole(CREDIT_PURCHASE_CENTS.max)} and run Claude models. Credits
              pay usage + {HOSTED_MARKUP_PERCENT}%.
            </li>
            <li>
              Run up to {DEFAULT_ACCOUNT_LIMITS.concurrentRuns} tests at once
              and{" "}
              {DEFAULT_ACCOUNT_LIMITS.monthlyMinutes.toLocaleString("en-US")}{" "}
              test minutes a month.
            </li>
          </ul>
          <a className={styles.primary} href="/sign-up">
            Create an account
          </a>
        </section>
        <section className={styles.plan} aria-labelledby="self-hosted">
          <div>
            <h2 id="self-hosted">Self-hosted</h2>
            <p className={styles.muted}>Your computer or servers</p>
          </div>
          <p className={styles.price}>No markup</p>
          <ul>
            <li>
              Use your own OpenAI, Anthropic, or Google key. Your provider bills
              you directly.
            </li>
            <li>
              Run the full app with Podman, or use the <code>lux</code> command
              line tool without an account.
            </li>
            <li>You set your own test limits.</li>
          </ul>
          <a className={styles.secondary} href="/support">
            Ask about self-hosting
          </a>
        </section>
      </div>

      <section aria-labelledby="example">
        <h2 id="example">Example</h2>
        <p>
          A test on {MODELS[EXAMPLE.model].name} uses{" "}
          {EXAMPLE.inputTokens.toLocaleString("en-US")} input tokens and{" "}
          {EXAMPLE.outputTokens.toLocaleString("en-US")} output tokens, and its
          browser runs for {EXAMPLE.sandboxMinutes} minutes.
        </p>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>
                <span className={styles.hidden}>Cost</span>
              </th>
              <th>Your key</th>
              <th>Lux credits</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Model tokens</td>
              <td>{usd(tokens)}</td>
              <td>{usd(markup(tokens))}</td>
            </tr>
            <tr>
              <td>Test browser</td>
              <td>{usd(browser)}</td>
              <td>{usd(markup(browser))}</td>
            </tr>
            <tr className={styles.total}>
              <td>Total</td>
              <td>{usd(tokens + browser)}</td>
              <td>{usd(markup(tokens + browser))}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <PricingRates rates={rates} markupPercent={HOSTED_MARKUP_PERCENT} />

      <section aria-labelledby="limits">
        <h2 id="limits">Limits and charges</h2>
        <dl className={styles.faq}>
          <div>
            <dt>How do I control what a test costs?</dt>
            <dd>
              Each test has a time limit and a cost limit. You can change both.
              Lux stops the test when it reaches either one.{" "}
              {COST_LIMIT_OVERAGE} Set them when you create or edit an agent.
              <div
                className={styles.fields}
                role="img"
                aria-label={`${TIME_LIMIT_FIELD}: ${DEFAULT_TEST.maxMinutes}. ${COST_LIMIT_FIELD}: ${costLimit}.`}
              >
                <div className={styles.field} aria-hidden="true">
                  <span>{TIME_LIMIT_FIELD}</span>
                  <span className={styles.value}>
                    {DEFAULT_TEST.maxMinutes}
                  </span>
                </div>
                <div className={styles.field} aria-hidden="true">
                  <span>{COST_LIMIT_FIELD}</span>
                  <span className={styles.value}>{costLimit}</span>
                </div>
              </div>
            </dd>
          </div>
          <div>
            <dt>What counts as usage?</dt>
            <dd>
              With Lux credits, everything Anthropic bills us to run your test,
              plus {HOSTED_MARKUP_PERCENT}%. That&apos;s model tokens and
              browser time, for tests, draft fixes, and fix checks. With your
              own key, your provider bills you and Lux adds nothing.
            </dd>
          </div>
          <div>
            <dt>Does stopping a test refund it?</dt>
            <dd>No. Work already done is charged.</dd>
          </div>
        </dl>
      </section>

      <div className={styles.cta}>
        <a className={styles.primary} href="/sign-up">
          Create an account
        </a>
        <span className={styles.muted}>
          Questions? <a href="/support">Contact support</a>
        </span>
      </div>
    </>
  );
}
