import { z } from "zod";
import type { Storage } from "./storage.ts";
import type { Agent, Project } from "./domain.ts";

export const verificationSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    maxCostCents: z.number().int().min(1).max(500).default(25),
    totalBudgetCents: z.number().int().min(1).max(100000).default(100),
  })
  .strict();
export type VerificationSettings = z.infer<typeof verificationSettingsSchema>;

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
    maxMinutes: Math.min(agent.maxMinutes, 3),
    maxActions: Math.min(agent.maxActions, 50),
    maxCostCents: Math.min(
      agent.maxCostCents || settings.maxCostCents,
      settings.maxCostCents,
    ),
    maxFindings: 1,
  };
}
