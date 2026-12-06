import { MAX_RUN_MINUTES } from "./run-limits.ts";
import * as z from "zod";
import { MODEL_IDS } from "./models.ts";
import { EXECUTION_IDS } from "./execution.ts";
import type { PostgresStore } from "./postgres.ts";
export const launchDefaultsSchema = z
  .object({
    verificationMaxMinutes: z
      .number()
      .int()
      .min(1)
      .max(MAX_RUN_MINUTES)
      .optional(),
    model: z.enum(MODEL_IDS).optional(),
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
    model: z.enum(MODEL_IDS).nullable().optional(),
    applyToExistingAgents: z.boolean().optional(),
  })
  .refine(
    (input) => !input.applyToExistingAgents || !!input.model,
    "Choose a model to apply to existing agents.",
  );
export async function patchLaunchDefaults(
  store: PostgresStore,
  input: Omit<
    z.infer<typeof launchDefaultsPatchSchema>,
    "applyToExistingAgents"
  >,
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
// New agents that omit a model use the account default model.
export async function withDefaultModel<T extends { model?: unknown }>(
  store: PostgresStore,
  agent: T,
): Promise<T> {
  if (agent.model !== undefined) return agent;
  const { model } = await launchDefaults(store);
  return model ? { ...agent, model } : agent;
}
