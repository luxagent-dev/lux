// Failures: the homepage shows a Lux credit price that differs from what
// billing charges for the same usage, or leaves out or rounds one.
import test from "node:test";
import assert from "node:assert/strict";
import { creditPrices } from "../app/pricing-content.ts";
import { BROWSER_HOUR, EXAMPLE } from "../app/pricing-example.ts";
import { anthropicUsage } from "../src/anthropic-provider.ts";
import { modelEstimate, workerCharge } from "../src/costs.ts";
import { MODEL_IDS, MODELS, modelPrice, type ModelId } from "../src/models.ts";
import { PREPAID_MARKUP_PERCENT } from "../src/prepaid.ts";

type Usage = Parameters<typeof anthropicUsage>[0];
const now = Date.now();

// What billing takes from the credit balance for this usage, in dollars.
function charged(model: ModelId, usage: Partial<Usage>) {
  const price = modelPrice(model, now);
  const cost = modelEstimate(
    anthropicUsage({ input_tokens: 0, output_tokens: 0, ...usage }),
    price,
  )!;
  const billing = {
    mode: "prepaid" as const,
    usageVersion: 2,
    markupPercent: PREPAID_MARKUP_PERCENT,
    modelPrice: price,
  };
  return workerCharge({ billing } as never, cost.micros) / 1e6;
}
const dollars = (text: string) => Number(text.replace("$", ""));

test("each credit price is what billing charges", () => {
  const { models, browser, cached } = creditPrices(now);
  const claude = MODEL_IDS.filter((id) => id.startsWith("claude-"));
  assert.equal(models.length, claude.length, "Every price charged is listed.");
  for (const id of claude) {
    const row = models.find(
      ({ name }) => `Claude ${name}` === MODELS[id].name,
    )!;
    const million = 1_000_000;
    assert.equal(dollars(row.input), charged(id, { input_tokens: million }));
    assert.equal(dollars(row.output), charged(id, { output_tokens: million }));
    assert.equal(
      dollars(row.cached),
      charged(id, { cache_read_input_tokens: million }),
    );
    for (const [kind, times] of [
      ["ephemeral_5m_input_tokens", 1.25],
      ["ephemeral_1h_input_tokens", 2],
    ] as const)
      assert.equal(
        charged(id, { cache_creation: { [kind]: million } }),
        Number((dollars(row.input) * times).toFixed(6)),
      );
  }
  assert.match(cached, /1\.25 times .* 2 times /);
  assert.ok(browser.includes(`${BROWSER_HOUR} for each hour`));
  assert.equal(
    dollars(BROWSER_HOUR),
    charged(EXAMPLE.model, { active_seconds: 3600 }),
  );
});

test("the example costs what billing charges for it", () => {
  const cost = charged(EXAMPLE.model, {
    input_tokens: EXAMPLE.inputTokens,
    output_tokens: EXAMPLE.outputTokens,
    active_seconds: EXAMPLE.sandboxMinutes * 60,
  });
  assert.ok(creditPrices(now).example.includes(`about $${cost.toFixed(2)}.`));
});
