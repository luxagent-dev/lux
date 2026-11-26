import { MAX_RUN_MINUTES } from "./run-limits.ts";
import { z } from "zod";
import { MODEL_IDS } from "./models.ts";
import { EXECUTION_IDS } from "./execution.ts";
import type { PostgresStore } from "./postgres.ts";
export const launchDefaultsSchema = z
  .object({
    model: z.enum(MODEL_IDS).optional(),
    execution: z.enum(EXECUTION_IDS).optional(),
    maxMinutes: z.number().int().min(1).max(MAX_RUN_MINUTES).optional(),
    maxCostCents: z.number().int().min(1).max(100000).optional(),
  })
  .strict();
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
