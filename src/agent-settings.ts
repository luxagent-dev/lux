import { CLI_IDS } from "./cli-catalog.ts";
import { selectClis, isCatalogPlan } from "./software-plan.ts";
import { createHash } from "node:crypto";
import * as z from "zod";
import { agentSchema, ensure, ruleSchema } from "./domain.ts";
import type { Agent } from "./domain.ts";

export const formSections = [
  "basics",
  "instructions",
  "model",
  "budget",
  "guardrails",
  "rule",
  "schedule",
  "timing",
  "schedule_limits",
  "notifications",
  "tools",
  "files",
  "clis",
] as const;
export type FormSection = (typeof formSections)[number];
export function formVersion(agent: Agent, section: FormSection) {
  const keys = {
    basics: ["name", "role", "task"],
    instructions: ["systemPrompt"],
    model: ["model", "execution", "providerKeyId"],
    budget: [
      "maxMinutes",
      "verificationMaxMinutes",
      "maxFindings",
      "maxCostCents",
      "mode",
    ],
    guardrails: ["strictBrowserScope", "requireCleanup", "additionalOrigins"],
    rule: ["rules"],
    schedule: ["intervalMinutes", "cronExpression", "scheduleWindow"],
    timing: [
      "intervalMinutes",
      "cronExpression",
      "scheduleTimeZone",
      "scheduleStartAt",
      "scheduleEndAt",
      "maxScheduledRuns",
    ],
    schedule_limits: [
      "maxScheduledMinutes",
      "maxScheduledCostCents",
      "stopOnFinding",
      "schedulePaymentMethod",
    ],
    notifications: ["notificationEvents"],
    tools: ["mcpTools", "apiCredentials"],
    files: ["inputFiles"],
    clis: ["software"],
  }[section];
  return createHash("sha256")
    .update(JSON.stringify(keys.map((key) => agent[key as keyof Agent])))
    .digest("hex")
    .slice(0, 12);
}
export function parseFormSave(argument: string, agent: Agent) {
  const data = z
    .object({
      section: z.enum(formSections),
      version: z.string(),
      index: z.number().int().min(0).max(99),
      values: z.record(z.string(), z.unknown()),
      remove: z.boolean().optional(),
    })
    .strict()
    .parse(JSON.parse(argument));
  ensure(
    data.version === formVersion(agent, data.section),
    "These settings changed after this form opened. Open Edit again to use the current settings.",
    409,
  );
  const values = { ...data.values };
  if (data.section === "clis") {
    ensure(
      !agent.software || isCatalogPlan(agent.software),
      "Edit this custom software plan in the Lux workspace.",
      409,
    );
    const values = z
      .object({ clis: z.array(z.enum(CLI_IDS)).max(3) })
      .strict()
      .parse(data.values);
    return { software: selectClis(agent.software, values.clis) ?? null };
  }

  if (data.section === "basics" && Object.hasOwn(values, "taskParts")) {
    const parts = z
      .array(z.string().max(4000))
      .length(3)
      .parse(values.taskParts);
    const unchanged = parts.every(
      (part, i) =>
        part.trim() === agent.task.slice(i * 4000, (i + 1) * 4000).trim(),
    );
    values.task = unchanged
      ? agent.task
      : parts.filter((part) => part.trim()).join("\n") +
        agent.task.slice(12000);
    delete values.taskParts;
  }
  if (data.section === "rule") {
    const rules = agent.rules.slice();
    ensure(
      data.index <= rules.length && (!data.remove || data.index < rules.length),
      "This scope rule is unavailable.",
    );
    if (data.remove) rules.splice(data.index, 1);
    else
      rules.splice(
        data.index,
        data.index === rules.length ? 0 : 1,
        ruleSchema.parse(values),
      );
    // An empty array has a broad default in the API. Never turn deletion into wider permission.
    ensure(
      rules.length > 0,
      "Keep at least one scope rule. Edit the last rule instead of removing it.",
    );
    return { rules };
  }
  const keys = {
    basics: ["name", "role", "task"],
    instructions: ["systemPrompt"],
    model: ["model", "execution", "providerKeyId"],
    budget: [
      "maxMinutes",
      "verificationMaxMinutes",
      "maxFindings",
      "maxCostCents",
      "mode",
    ],
    guardrails: ["strictBrowserScope", "requireCleanup", "additionalOrigins"],
    schedule: ["intervalMinutes", "cronExpression", "scheduleWindow"],
    timing: [
      "intervalMinutes",
      "cronExpression",
      "scheduleTimeZone",
      "scheduleStartAt",
      "scheduleEndAt",
      "maxScheduledRuns",
    ],
    schedule_limits: [
      "maxScheduledMinutes",
      "maxScheduledCostCents",
      "stopOnFinding",
      "schedulePaymentMethod",
    ],
    notifications: ["notificationEvents"],
    tools: ["mcpTools", "apiCredentials"],
    files: ["inputFiles"],
    clis: ["software"],
  }[data.section];
  ensure(
    Object.keys(values).every((key) => keys.includes(key)),
    "This form cannot change other settings.",
  );
  const clearable = new Set([
    "verificationMaxMinutes",
    "providerKeyId",
    "cronExpression",
    "scheduleStartAt",
    "scheduleEndAt",
    "maxScheduledRuns",
    "maxScheduledMinutes",
    "maxScheduledCostCents",
  ]);
  const present = Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== null),
  );
  const parsed = z.object(agentSchema.shape).partial().strict().parse(present);
  return Object.fromEntries([
    ...Object.entries(parsed).filter(([key]) => Object.hasOwn(values, key)),
    ...Object.entries(values).filter(
      ([key, value]) => value === null && clearable.has(key),
    ),
  ]);
}

// The editable configuration and target reviewed by the caller, excluding live
// schedule counters. Conditional saves check this under the account lock.
export function agentSettingsRevision(
  agent: Agent | z.infer<typeof agentSchema>,
  origin: string,
) {
  return settingsRevision(agentSchema.parse(agent), origin);
}

export function matchesQueuedSettings(
  agent: Agent,
  origin: string,
  revision: string,
) {
  const settings = agentSchema.parse(agent);
  if (settingsRevision(settings, origin) === revision) return true;
  // Reproduce the pre-deploy revision with only the former model ID.
  return (
    settings.model === "gemini-4-carbon" &&
    settingsRevision({ ...settings, model: "gemini-4-argon" }, origin) ===
      revision
  );
}

function settingsRevision(
  settings: z.infer<typeof agentSchema>,
  origin: string,
) {
  return createHash("sha256")
    .update(JSON.stringify([settings, origin]))
    .digest("hex")
    .slice(0, 12);
}
