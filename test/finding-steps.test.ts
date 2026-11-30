// Failure cases: numbers inside a sentence or version split a step; an
// out-of-order or partial list splits; marker text leaks into a step; steps on
// separate lines keep their markers; one sentence becomes a one-item list.
import test from "node:test";
import assert from "node:assert/strict";
import { reproductionSteps } from "../src/finding-steps.ts";

test("numbered steps on one line become separate steps", () => {
  assert.deepEqual(
    reproductionSteps(
      "1. Open https://docs.stripe.com/api?lang=node 2. Scroll to the Node.js sample. 3. Select Copy.",
    ),
    [
      "Open https://docs.stripe.com/api?lang=node",
      "Scroll to the Node.js sample.",
      "Select Copy.",
    ],
  );
  assert.deepEqual(reproductionSteps("1) Sign in; 2) Open billing"), [
    "Sign in;",
    "Open billing",
  ]);
});

test("steps on separate lines lose their markers", () => {
  assert.deepEqual(
    reproductionSteps("1. Open the cart\n2) Apply SAVE10\n- Pay\n\n• Reload"),
    ["Open the cart", "Apply SAVE10", "Pay", "Reload"],
  );
});

test("numbers that are not a 1, 2, 3 sequence stay in the text", () => {
  for (const text of [
    "Install Node 2. Then run the sample.",
    "Open v1.2 of the docs and select Copy.",
    "1. Open the page 3. Select Copy.",
    "Go to step 2. Select Copy 3. Paste it.",
    "Submit invalid credentials",
  ])
    assert.equal(reproductionSteps(text), undefined, text);
  assert.deepEqual(
    reproductionSteps("1. Install Node 22. 2. Run the sample."),
    ["Install Node 22.", "Run the sample."],
  );
});
