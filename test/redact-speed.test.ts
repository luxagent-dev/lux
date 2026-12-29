// Failures: removing secrets from text rebuilds it for every secret, even ones
// it does not contain; a secret survives next to an earlier replacement, inside
// another secret, or in its URL, JSON or HTML form; a secret that is part of
// the word "[redacted]" garbles replacements; a saved reference is removed; the
// environment's secrets are encoded again for each call; an environment secret
// that was just added, changed or removed is handled as if it was not.
import test from "node:test";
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
  const split = String.prototype.split;
  let splits = 0;
  String.prototype.split = function (this: string, ...args: never[]) {
    splits++;
    return split.apply(this, args);
  } as typeof split;
  try {
    assert.equal(redact(text, secrets), text);
    assert.equal(splits, 0, `Rebuilt text without secrets ${splits} times`);
    assert(redact(`${text}secret-7-value`, secrets).endsWith("[redacted]"));
    assert(splits > 0);
  } finally {
    String.prototype.split = split;
  }
});

test("environment secrets are encoded once until they change", () => {
  const name = "REDACT_SPEED_TOKEN";
  const encode = globalThis.encodeURIComponent;
  let encoded = 0;
  globalThis.encodeURIComponent = (value) => {
    encoded++;
    return encode(value);
  };
  try {
    process.env[name] = "first value&";
    assert.equal(redact("a first value& b"), "a [redacted] b");
    assert.equal(redact("a first%20value%26 b"), "a [redacted] b");
    encoded = 0;
    for (let index = 0; index < 20; index++) redact("a first value& b");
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
    globalThis.encodeURIComponent = encode;
    delete process.env[name];
  }
});
