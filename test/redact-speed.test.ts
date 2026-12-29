// Failures: removing secrets from text rebuilds it for every secret, even ones
// it does not contain; a secret survives next to an earlier replacement, inside
// another secret, or in its URL, JSON or HTML form; a secret that is part of
// the word "[redacted]" garbles replacements; a saved reference is removed; the
// environment's secrets are encoded again for each call; an environment secret
// that was just added, changed or removed is handled as if it was not.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { redact, secretVariants } from "../src/domain.ts";

test("text without secrets is checked, not rebuilt", () => {
  const secret = `p&"<'é ${"x".repeat(8)}`;
  for (const form of secretVariants([secret]))
    assert.equal(redact(`a ${form} b`, [secret]), "a [redacted] b");
  assert.equal(
    redact("abcdef abc", ["abc", "abcdef"]),
    "[redacted] [redacted]",
  );
  assert.equal(redact("onetwoone", ["one", "two"]), "[redacted]".repeat(3));
  // "act" is inside the replacement that the first secret leaves behind.
  assert.equal(redact("first act", ["first", "act"]), "[redacted] [redacted]");
  assert.equal(redact("{{secret:login}}", ["login"]), "{{secret:login}}");
  assert.deepEqual(
    redact({ token: "abc", items: ["see abc", 1, null] }, ["abc"]),
    {
      token: "[redacted]",
      items: ["see [redacted]", 1, null],
    },
  );

  const secrets = Array.from(
    { length: 40 },
    (_, index) => `secret-${index}-value`,
  );
  const text = "The checkout total is wrong. ".repeat(300);
  // Splitting a string is how redact rebuilds it.
  const split = mock.method(String.prototype, "split");
  try {
    assert.equal(redact(text, secrets), text);
    const splits = split.mock.callCount();
    assert.equal(splits, 0, `Rebuilt text without secrets ${splits} times`);
    assert(redact(`${text}secret-7-value`, secrets).endsWith("[redacted]"));
    assert(split.mock.callCount() > 0);
  } finally {
    split.mock.restore();
  }
});

test("environment secrets are encoded once until they change", () => {
  const name = "REDACT_SPEED_TOKEN";
  const encode = mock.method(globalThis, "encodeURIComponent");
  try {
    process.env[name] = "first value&";
    assert.equal(redact("a first value& b"), "a [redacted] b");
    assert.equal(redact("a first%20value%26 b"), "a [redacted] b");
    encode.mock.resetCalls();
    for (let index = 0; index < 20; index++) redact("a first value& b");
    const encoded = encode.mock.callCount();
    assert.equal(encoded, 0, `Encoded unchanged secrets ${encoded} times`);
    // One call's own secrets are used for that call only.
    assert.equal(
      redact("mine first value&", ["mine"]),
      "[redacted] [redacted]",
    );
    assert.equal(redact("mine"), "mine");
    // A longer secret that contains an environment secret goes first.
    assert.equal(
      redact("start-first value&-end", ["start-first value&-end"]),
      "[redacted]",
    );
    process.env[name] = "second value";
    assert.equal(
      redact("first value& second value"),
      "first value& [redacted]",
    );
    delete process.env[name];
    assert.equal(redact("second value"), "second value");
  } finally {
    encode.mock.restore();
    delete process.env[name];
  }
});
