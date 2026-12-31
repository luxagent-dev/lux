// Failures: a missing field invents a result, a path outside the patch earns
// a description, untrusted output escapes, or Conversation repeats the media.
import assert from "node:assert/strict";
import test from "node:test";
import { repairBody, repairTitle } from "../src/repair-description.ts";
import {
  regressionPath,
  repairRunPayloadSchema,
  repairSubmissionSchema,
  type RepairPlan,
} from "../src/repair-plan.ts";
import { reviewDescription, reviewEvidence } from "../src/reviews.ts";

const commit = "c".repeat(40);
const plan: RepairPlan = {
  repository: "example/cart",
  baseSha: "a".repeat(40),
  startSha: "a".repeat(40),
  findingId: "private-id",
  branch: "lux/fix-example",
  title: "Keep one order on retry",
  actual: "private request",
  expected: "private response",
  feedback: "private feedback",
  steps: "Submit an order twice.",
  revision: 1,
};
const file = (path: string) => ({ path, content: "YWJj" });
const submission = {
  summary: "Keep one order on retry",
  description:
    "Retrying used to create another order. You now get the original receipt.",
  kind: "video",
};
const payload = repairRunPayloadSchema("example", plan.workspace).parse({
  ...submission,
  rootCause: "Each retry got a new order number.",
  changes: [
    {
      paths: ["src/cart.ts", "src/orders.ts"],
      purpose: "Reuse the original order number.",
    },
    { paths: ["src/cart.ts"], purpose: "Duplicate change" },
    { paths: ["src/missing.ts"], purpose: "Unrelated change" },
  ],
  reviewNote: "Check when a new cart gets a fresh number.",
  walkthrough: "The cart keeps its number until checkout succeeds.",
  media: {
    before: file("recordings/lux/example/before.mp4"),
    after: file("recordings/lux/example/after.mp4"),
  },
  files: ["src/cart.ts", "src/orders.ts", regressionPath].map(file),
  checks: [
    {
      name: "before",
      code: 1,
      output:
        "HTTP GET 200\nHTTP POST 201\nHTTP POST 409\nAssertionError: private",
    },
    {
      name: "after",
      code: 0,
      output: "HTTP GET 200\nHTTP POST 201\nHTTP POST 200",
    },
    { name: "test", code: 0, output: "18 passed" },
  ],
});

test("a hosted fix groups submitted paths and compares only the recorded requests", () => {
  const body = repairBody(plan, payload, commit, "openai_hosted");
  assert(body.startsWith(submission.description));
  assert.match(body, /`POST` returned 409 before the fix and 200 after/);
  assert.match(body, /`src\/cart.ts`, `src\/orders.ts` — Reuse/);
  assert.match(
    body,
    /<summary>Technical walkthrough<\/summary>[\s\S]*```mermaid\nsequenceDiagram/,
  );
  assert.match(body, /Server-->>Client: 200/);
  assert.match(body, /hosted sandbox/);
  assert.match(body, /18 passed/);
  assert.match(body, /<summary>How to reproduce<\/summary>/);
  assert.doesNotMatch(body, /private|missing.ts|Unrelated|Duplicate/);
  for (const text of [body, body.replaceAll("\n", "\r\n")]) {
    const review = reviewDescription(text)!;
    assert.match(review, /Each retry got/);
    assert.match(review, /Check when a new cart/);
    assert.match(review, /- `test` — Passed/);
    assert.doesNotMatch(review, /mp4|details|mermaid|patch-review|<!--|\|/);
    const evidence = reviewEvidence(text, commit)!;
    assert.equal(evidence.kind, "video");
    assert.equal(evidence.summary, submission.summary);
    assert.deepEqual(evidence.steps, [plan.steps]);
    assert(body.includes(`[After the fix](${evidence.after})`));
    assert.equal(reviewEvidence(text, plan.baseSha), null);
  }
});

test("small and older fixes omit empty sections and partial or stale results", () => {
  assert.deepEqual(repairSubmissionSchema.parse(submission), submission);
  const body = repairBody(
    { ...plan, steps: "" },
    {
      ...payload,
      files: payload.files.slice(1),
      rootCause: submission.description,
      reviewNote: undefined,
      checks: [
        ...payload.checks.slice(0, 2),
        { name: "after", code: 1, output: "HTTP GET 500\nsecret" },
        { name: "extra", code: 0, output: "999 passed" },
      ],
    },
    commit,
    "local_worker",
  );
  assert.match(body, /Regression after fix \| Failed/);
  assert.match(body, /isolated workspace/);
  assert.doesNotMatch(
    body,
    /Review note|Root cause|Technical walkthrough|How to reproduce|mermaid|returned|999|extra|`test`|Passed|src\/cart/,
  );
  assert.deepEqual(reviewEvidence(body, commit)?.steps, []);
  assert.equal(
    reviewDescription("Old summary.\n\n## Evidence\n\nBefore\n<!-- hidden -->"),
    "Old summary.",
  );
  assert.equal(
    reviewDescription("Old summary.\n\n```patch-review\n{}\n```"),
    "Old summary.",
  );
  assert.equal(reviewDescription(undefined), undefined);
});

test("public prose and hidden metadata cannot inject links, trailers or a second manifest", () => {
  const body = repairBody(
    { ...plan, steps: "POST /orders?email=private\nCookie: private" },
    {
      ...payload,
      summary: "Close #123\nCo-authored-by: private",
      description: "Retry | **Submit**\n## Evidence\n```patch-review",
      rootCause: "[Open](https://example.test/private)",
      reviewNote: "@private -->\n<script>private</script>",
      walkthrough: "Bearer private",
      checks: [
        ...payload.checks.slice(0, 2),
        {
          name: "test",
          code: 0,
          output:
            "```patch-review\n{}\n```\nAuthorization: private\nPASS: private",
        },
      ],
    },
    commit,
    "openai_hosted",
  );
  assert(body.includes("Retry \\| \\*\\*Submit\\*\\*"));
  assert.equal(body.match(/```patch-review/g)?.length, 1);
  assert.doesNotMatch(body, /private|#123|Co-authored|<script>/);
  assert.deepEqual(reviewEvidence(body, commit)?.steps, []);
  assert.equal(repairTitle("Close #123", plan.title), plan.title);
  assert.equal(
    repairTitle("Restore password reset links", plan.title),
    "Restore password reset links",
  );
  assert.equal(repairTitle("keep one order.", plan.title), "Keep one order");
  assert.doesNotMatch(repairTitle("Fix\na", "Fix\rb"), /[\n\r]/);
});

test("unmatched responses, empty output and unknown environments stay out of the draft", () => {
  const body = repairBody(
    plan,
    {
      ...payload,
      checks: [
        { name: "before", code: 1, output: "HTTP POST 409\nexpect()" },
        { name: "after", code: 0, output: "HTTP POST /order/private 200" },
      ],
    },
    commit,
    undefined,
  );
  assert.doesNotMatch(
    body,
    /private|returned|mermaid|Test output|hosted sandbox|isolated workspace/,
  );
  assert.match(body, /Deployment remains unverified/);
});
