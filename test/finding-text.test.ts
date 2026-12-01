// Failure cases: a snake_case identifier stays plain; prose, product names,
// domains, abbreviations or file names become code; part of a URL or path
// becomes code; text inside backticks is formatted twice; sentence punctuation
// is pulled into a code span; text is lost or reordered.
import test from "node:test";
import assert from "node:assert/strict";
import { findingTextParts } from "../src/finding-text.ts";

const show = (text: string) =>
  findingTextParts(text)
    .map((part) =>
      part.kind === "code"
        ? `[${part.value}]`
        : part.kind === "link"
          ? `<${part.value}>`
          : part.value,
    )
    .join("");

test("identifiers and calls become code, punctuation stays outside", () => {
  assert.equal(
    show("The invoice ignores automatic_tax, so tax is zero."),
    "The invoice ignores [automatic_tax], so tax is zero.",
  );
  assert.equal(
    show("Set invoice.automatic_tax.enabled before stripe.invoices.create()."),
    "Set [invoice.automatic_tax.enabled] before [stripe.invoices.create()].",
  );
  assert.equal(show("`});` is missing"), "[});] is missing");
});

test("prose, names, domains and URLs are not formatted as code", () => {
  for (const text of [
    "The PaymentIntent fails on docs.stripe.com, e.g. in the U.S. sample.",
    "Paste into index.js and run it.",
    "Open the 2nd step and retry 3 times.",
    "Contact ops_team@example.com about it.",
  ])
    assert.equal(show(text), text, text);
  assert.equal(
    show("Open https://docs.stripe.com/api/payment_intents/create?lang=node."),
    "Open <https://docs.stripe.com/api/payment_intents/create?lang=node>.",
  );
  assert.equal(
    show("POST /v1/payment_intents returns 400."),
    "POST /v1/payment_intents returns 400.",
  );
  assert.equal(
    show("Run `node index.js` with automatic_tax"),
    "Run [node index.js] with [automatic_tax]",
  );
});
