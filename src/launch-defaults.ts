import { modelInput } from "./model-input.ts";
import { MAX_RUN_MINUTES } from "./run-limits.ts";
import * as z from "zod";

import { EXECUTION_IDS } from "./execution.ts";
import type { Agent } from "./domain.ts";
import { modelProvider, supportsCredits, type ModelId } from "./models.ts";
import type { PostgresStore } from "./postgres.ts";
import { digest } from "./secrets.ts";
export const launchDefaultsSchema = z
  .object({
    verificationMaxMinutes: z
      .number()
      .int()
      .min(1)
      .max(MAX_RUN_MINUTES)
      .optional(),
    model: modelInput.optional(),
    execution: z.enum(EXECUTION_IDS).optional(),
    maxMinutes: z.number().int().min(1).max(MAX_RUN_MINUTES).optional(),
    maxCostCents: z.number().int().min(1).max(100000).optional(),
  })
  .strict();
export const launchDefaultsPatchSchema = launchDefaultsSchema
  .extend({
    verificationMaxMinutes: z
      .number()
      .int()
      .min(1)
      .max(MAX_RUN_MINUTES)
      .nullable()
      .optional(),
    model: modelInput.nullable().optional(),
    applyToExistingAgents: z.boolean().optional(),
    confirmScheduleChanges: z.string().optional(),
  })
  .refine(
    (input) => !input.applyToExistingAgents || !!input.model,
    "Choose a model to apply to existing agents.",
  )
  .refine(
    (input) =>
      input.confirmScheduleChanges === undefined || input.applyToExistingAgents,
    "Use confirmScheduleChanges with applyToExistingAgents.",
  );

type DefaultsPatch = Omit<
  z.infer<typeof launchDefaultsPatchSchema>,
  "applyToExistingAgents" | "confirmScheduleChanges"
>;

// Use the workspace's stable agent order. Include every target of the model
// change, even when only some schedules need a different payment method.
export function schedulePaymentPlan(
  owner: string,
  patch: DefaultsPatch & { model: ModelId },
  agents: Agent[],
) {
  const provider = modelProvider(patch.model);
  const schedules = agents
    .filter(
      (agent) =>
        agent.schedulePaymentMethod === "prepaid" &&
        !supportsCredits(patch.model, agent.execution),
    )
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      from: "prepaid",
      to: "customer_key",
      provider,
      execution: agent.execution ?? "openai_hosted",
    }));
  const targets = agents.map((agent) => [
    agent.id,
    agent.name,
    agent.model,
    agent.schedulePaymentMethod,
    agent.execution,
    agent.connectorId,
    agent.providerKeyId,
  ]);
  return {
    model: patch.model,
    schedules,
    revision: digest(JSON.stringify([owner, patch, targets, schedules])),
  };
}

export async function patchLaunchDefaults(
  store: PostgresStore,
  input: DefaultsPatch,
) {
  const result = await store.query(
    "INSERT INTO lux_launch_defaults(owner,settings) VALUES($1,jsonb_strip_nulls($2::jsonb)) ON CONFLICT(owner) DO UPDATE SET settings=jsonb_strip_nulls(lux_launch_defaults.settings || $2::jsonb) RETURNING settings",
    [store.owner, JSON.stringify(input)],
  );
  return launchDefaultsSchema.parse(result.rows[0].settings);
}
export async function launchDefaults(store: PostgresStore) {
  return launchDefaultsSchema.parse(
    (
      await store.query(
        "SELECT settings FROM lux_launch_defaults WHERE owner=$1",
        [store.owner],
      )
    ).rows[0]?.settings || {},
  );
}
