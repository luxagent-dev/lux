import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { effectiveFixRule, eligibleForDraft } from "../src/repair-rules.ts";
import { repairSettingsSchema } from "../src/repair-plan.ts";
import { runStartSchema } from "../src/domain.ts";

test("a run can narrow drafting but never opt back into automatic fixes", () => {
  const agentId = randomUUID();
  const project = repairSettingsSchema.parse({
    enabled: true,
    repository: "org/store",
    minimumSeverity: "high",
    agentRules: { [agentId]: "manual" },
  });
  assert.equal(effectiveFixRule(project, agentId, "critical"), "manual");
  assert.equal(effectiveFixRule(project, randomUUID()), "high");
  assert.equal(
    effectiveFixRule(
      { ...project, manualOnly: true },
      randomUUID(),
      "critical",
    ),
    "manual",
  );
  assert.equal(
    effectiveFixRule({ ...project, enabled: false }, agentId),
    "off",
  );
  assert.equal(
    runStartSchema.safeParse({ fixPreference: "all" }).success,
    false,
  );
  assert.equal(
    runStartSchema.parse({ fixPreference: "manual" }).fixPreference,
    "manual",
  );
  for (const field of [
    { dailyLimit: 4 },
    { dailyBudgetCents: 0 },
    { revisionLimit: 4 },
    { minimumSeverity: "other" },
    { agentRules: { [agentId]: "all" } },
  ])
    assert.equal(
      repairSettingsSchema.safeParse({ ...project, ...field }).success,
      false,
    );
});
test("drafts stay within the rolling projected budget and finding filters", () => {
  const source = { agentId: randomUUID() };
  const settings = repairSettingsSchema.parse({
    enabled: true,
    repository: "org/store",
    dailyLimit: 2,
    dailyBudgetCents: 200,
    minimumSeverity: "high",
    findingType: "regression",
  });
  const finding = { severity: "high", regressionOf: randomUUID() } as const;
  assert(eligibleForDraft(settings, finding, source, 1, 100));
  assert(!eligibleForDraft(settings, finding, source, 2, 100));
  assert(!eligibleForDraft(settings, finding, source, 1, 101));
  assert(
    !eligibleForDraft(
      settings,
      { ...finding, severity: "medium" },
      source,
      0,
      0,
    ),
  );
  assert(!eligibleForDraft(settings, { severity: "critical" }, source, 0, 0));
  assert(
    !eligibleForDraft(
      settings,
      finding,
      { ...source, fixPreference: "critical" },
      0,
      0,
    ),
  );
});
