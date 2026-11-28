// Failures: a channel repeats the full report; URLs and mentions are unsafe;
// actionable details are missing; verification starts without review; previews
// have live paid controls; a screenshot from another run is attached.
import test from "node:test";
import assert from "node:assert/strict";
import { renderDiscordFinding } from "../src/discord-finding-presentation.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Finding, Run } from "../src/domain.ts";

export const finding = {
  id: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222",
  projectId: "33333333-3333-4333-8333-333333333333",
  title: "Tax links open the wrong Invoice field",
  status: "suspected",
  severity: "medium",
  impact:
    "Developers are sent to the wrong reference while investigating failed invoices.",
  steps: "1. Open the subscription guide. 2. Follow automatic_tax.",
  actual: "The last_finalization_error field opens.",
  expected: "The automatic_tax field opens.",
  suggestedFix:
    "Point both links to https://docs.stripe.com/api/invoices/object#invoice_object-automatic_tax.",
  evidenceIds: [],
  createdAt: new Date().toISOString(),
} as unknown as Finding;
export const run = {
  id: finding.runId,
  agentId: finding.id,
  state: "completed",
  snapshot: {
    agent: agentSchema.parse({ projectId: finding.projectId, mode: "vanilla" }),
    project: projectSchema.parse({ origin: "https://docs.stripe.com" }),
  },
} as Run;

test("a finding has a concise channel summary and one complete thread message", () => {
  const root = renderDiscordFinding(
    finding,
    run,
    "https://luxagent.dev",
    "summary",
  );
  const detail = renderDiscordFinding(
    finding,
    run,
    "https://luxagent.dev",
    "detail",
  );
  const rootText = JSON.stringify(root);
  const text = JSON.stringify(detail, (_key, value) =>
    typeof value === "string" ? value.replaceAll("\\_", "_") : value,
  );
  assert(rootText.includes(finding.title));
  assert(rootText.includes("docs.stripe.com"));
  assert(!rootText.includes(finding.steps));
  assert(!rootText.includes("Verify fix"));
  assert(!rootText.includes('"type":17'));
  for (const value of [
    "Reproduce",
    finding.actual,
    finding.expected,
    "Suggested fix",
    "Verify fix",
    "Open in Lux",
  ])
    assert(text.includes(value), value);
  assert(
    !text.includes(
      "https://docs.stripe.com/api/invoices/object#invoice_object-automatic_tax" +
        ".\\n",
    ),
  );
  assert(
    text.includes(
      "[Invoice.automatic_tax](https://docs.stripe.com/api/invoices/object#invoice_object-automatic_tax)",
    ),
  );
  assert(!text.includes('"label":"Help"'));
  assert.deepEqual(detail.allowed_mentions, { parse: [] });
  assert(text.includes("lux:verify-fix:" + finding.id));
  const preview = JSON.stringify(
    renderDiscordFinding(finding, run, "https://luxagent.dev", "detail", {
      preview: true,
    }),
  );
  assert(preview.includes('"disabled":true'));
  assert(preview.includes("Design preview"));
  const unsafe = JSON.stringify(
    renderDiscordFinding(
      { ...finding, title: "Bad <@everyone> [link](https://evil.test)" },
      run,
      "https://luxagent.dev",
      "summary",
    ),
  );
  assert(!unsafe.includes("<@everyone>"));
});
