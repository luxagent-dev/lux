import type { Finding, Run } from "./domain.ts";
import type { RepairSettings } from "./repair-plan.ts";

// One run and one agent can only narrow the project policy. A later edit
// may restrict a waiting finding further, never override its run's opt-out.
export const fixChoices = ["manual", "critical"] as const;
export type FixChoice = (typeof fixChoices)[number];
export const severityLevels = ["low", "medium", "high", "critical"] as const;
export const severityLabels = {
  low: "All severities",
  medium: "Medium and above",
  high: "High and critical",
  critical: "Critical only",
};

export function effectiveFixRule(
  settings: RepairSettings | undefined,
  agentId: string,
  once?: FixChoice,
) {
  if (!settings?.enabled) return "off";
  const preference = settings.agentRules?.[agentId];
  if (settings.manualOnly || preference === "manual" || once === "manual")
    return "manual";
  if (preference === "critical" || once === "critical") return "critical";
  return settings.minimumSeverity ?? "low";
}

export function withinDraftLimits(
  settings: RepairSettings,
  recent: number,
  reservedCents: number,
) {
  return (
    recent < (settings.dailyLimit ?? 3) &&
    (settings.dailyBudgetCents === undefined ||
      reservedCents + settings.maxCostCents <= settings.dailyBudgetCents)
  );
}

export function eligibleForDraft(
  settings: RepairSettings,
  finding: Pick<Finding, "severity" | "regressionOf">,
  source: Pick<Run, "agentId" | "fixPreference">,
  recent: number,
  reservedCents: number,
) {
  const rule = effectiveFixRule(settings, source.agentId, source.fixPreference);
  if (rule === "off" || rule === "manual") return false;
  if (
    rule !== "low" &&
    severityLevels.indexOf(finding.severity) < severityLevels.indexOf(rule)
  )
    return false;
  if (
    settings.findingType &&
    (settings.findingType === "regression") !== Boolean(finding.regressionOf)
  )
    return false;
  return withinDraftLimits(settings, recent, reservedCents);
}
