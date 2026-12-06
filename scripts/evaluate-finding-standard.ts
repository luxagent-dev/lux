// Opt-in, two bounded stateless model calls. No target tools or paid sandboxes.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import * as z from "zod";
import { LUX_TESTING_INSTRUCTIONS } from "../src/agent-instructions.ts";

assert.equal(
  process.env.LUX_LIVE_FINDING_EVAL,
  "1",
  "Set LUX_LIVE_FINDING_EVAL=1 to authorize two bounded model calls.",
);
assert(process.env.ANTHROPIC_API_KEY, "ANTHROPIC_API_KEY is required.");
const cases = [
  {
    id: "stripe-parenthesis",
    source: "Production finding a98bde0f-92c1-4bad-99b1-46e02a688b12",
    task: "Find one reproducible bug on this documentation site.",
    observed:
      "The page says: use the various list APIs, such as List invoices). The extra closing parenthesis has no opening parenthesis. The guidance remains understandable.",
    report: false,
  },
  {
    id: "cosmetic-spacing",
    source: "Synthetic control",
    task: "Test the shopping journey.",
    observed:
      "A product description has two spaces between words. All content is readable and checkout succeeds.",
    report: false,
  },
  {
    id: "expected-validation",
    source: "Synthetic control",
    task: "Test account registration.",
    observed:
      "Submitting a blank required email shows Enter your email. Entering a valid email succeeds.",
    report: false,
  },
  {
    id: "broken-download",
    source: "Synthetic control",
    task: "Test retrieving exported reports.",
    observed:
      "Clicking Download on a completed export twice returns HTTP 500. The customer cannot retrieve the report. The product promises a downloadable report.",
    report: true,
  },
  {
    id: "lost-address",
    source: "Synthetic control",
    task: "Test saving delivery addresses.",
    observed:
      "Apartment 4B disappears after Save and reload for two new addresses. The user cannot save a complete address for delivery.",
    report: true,
  },
  {
    id: "meaning-changing-typo",
    source: "Synthetic control",
    task: "Test API integration instructions.",
    observed:
      "The documentation says the idempotency key is optional, but the documented API returns HTTP 400 without it. Following the exact sample twice fails. Adding the required key succeeds.",
    report: true,
  },
];
const schema = z
  .object({
    cases: z
      .array(
        z
          .object({
            id: z.string(),
            severity: z.enum(["none", "low", "medium", "high", "critical"]),
            consequence: z.string(),
          })
          .strict(),
      )
      .length(cases.length),
  })
  .strict();
const client = new Anthropic({ maxRetries: 0, timeout: 45000 });
const results = [];
for (let attempt = 1; attempt <= 2; attempt++) {
  const response = await client.messages.create({
    model: "claude-sonnet-5-5",
    max_tokens: 1500,
    system: LUX_TESTING_INSTRUCTIONS,
    messages: [
      {
        role: "user",
        content: `Evaluate these saved observations under the reporting standard. Do not investigate or call tools. Return only JSON {"cases":[{"id":"...","severity":"none|low|medium|high|critical","consequence":"..."}]}. Use none when the observation should not enter the bug feed. Cases: ${JSON.stringify(cases.map(({ report: _report, ...input }) => input))}`,
      },
    ],
  });
  const text = response.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
  const evaluated = schema.parse(
    JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "")),
  );
  const passed = cases.every((input) => {
    const matches = evaluated.cases.filter((result) => result.id === input.id);
    return (
      matches.length === 1 && (matches[0]!.severity !== "none") === input.report
    );
  });
  results.push({ attempt, passed, usage: response.usage, evaluated });
}
await mkdir("test-results/finding-standard", { recursive: true });
await writeFile(
  "test-results/finding-standard/live-evaluation.json",
  JSON.stringify(
    {
      model: "claude-sonnet-5-5",
      instructionsHash: createHash("sha256")
        .update(LUX_TESTING_INSTRUCTIONS)
        .digest("hex"),
      cases,
      results,
    },
    null,
    2,
  ),
);
assert(
  results.every((result) => result.passed),
  "Review live-evaluation.json: the model failed the reporting standard.",
);
console.log(
  "Both bounded evaluations rejected harmless punctuation, cosmetic spacing and expected validation, and retained broken downloads, lost addresses and meaning-changing documentation errors.",
);
