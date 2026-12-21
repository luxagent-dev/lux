import { MAX_RUN_MINUTES } from "./run-limits.ts";
import * as z from "zod";
import type { Storage } from "./storage.ts";
import type { Agent, Project } from "./domain.ts";

export const verificationMinutesSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_RUN_MINUTES);
export const agentVerificationDefaultSchema = z
  .object({ maxMinutes: verificationMinutesSchema.nullable() })
  .strict();
export async function agentVerificationDefault(
  store: Storage,
  agentId: string,
  accountMaxMinutes?: number,
) {
  const agent = await store.get("agent", agentId);
  return {
    maxMinutes: agent.verificationMaxMinutes ?? null,
    accountMaxMinutes: accountMaxMinutes ?? null,
    effectiveMaxMinutes:
      agent.verificationMaxMinutes ?? accountMaxMinutes ?? agent.maxMinutes,
  };
}
export async function saveAgentVerificationDefault(
  store: Storage,
  agentId: string,
  raw: unknown,
) {
  const { maxMinutes } = agentVerificationDefaultSchema.parse(raw);
  await store.update("agent", agentId, {
    verificationMaxMinutes: maxMinutes ?? undefined,
  });
}

export const verificationSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    maxCostCents: z.number().int().min(1).max(500).default(25),
    totalBudgetCents: z.number().int().min(1).max(100000).default(100),
  })
  .strict();
export type VerificationSettings = z.infer<typeof verificationSettingsSchema>;
// A new project checks its findings, within the default lifetime budget. The
// schema default stays off, so projects saved without a choice never start
// spending.
export const newProjectVerification = () => ({
  verificationSettings: verificationSettingsSchema.parse({ enabled: true }),
  verificationEnabledAt: new Date().toISOString(),
});

export async function verificationStatus(store: Storage, projectId: string) {
  const project = await store.get("project", projectId);
  const settings = verificationSettingsSchema.parse(
    project.verificationSettings || {},
  );
  const reservedCents = project.verificationReservedCents || 0;
  return {
    settings,
    reservedCents,
    remainingCents: Math.max(0, settings.totalBudgetCents - reservedCents),
  };
}

export async function saveVerificationSettings(
  store: Storage,
  projectId: string,
  raw: unknown,
) {
  const settings = verificationSettingsSchema.parse(raw);
  return store.transaction(async () => {
    const project = await store.get("project", projectId);
    await store.update("project", projectId, {
      verificationSettings: settings,
      verificationEnabledAt: settings.enabled
        ? project.verificationSettings?.enabled && project.verificationEnabledAt
          ? project.verificationEnabledAt
          : new Date().toISOString()
        : undefined,
    });
    // Reserved budgets are lifetime totals. Disabling, editing, and re-enabling
    // never replenish them. Only an explicit larger total permits more checks.
    return verificationStatus(store, projectId);
  });
}

export function verificationLimits(agent: Agent, project: Project) {
  const settings = verificationSettingsSchema.parse(
    project.verificationSettings || {},
  );
  return {
    maxMinutes: agent.maxMinutes,
    maxCostCents: Math.min(
      agent.maxCostCents || settings.maxCostCents,
      settings.maxCostCents,
    ),
    maxFindings: 1,
  };
}
