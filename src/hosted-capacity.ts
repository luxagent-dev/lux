import { AdmissionCapacityError } from "./admission-errors.ts";
import { NATIVE_RUN_SQL } from "./native-execution.ts";
import { platformLimits, type PlatformLimits } from "./platform-limits.ts";
import type { PostgresStore } from "./postgres.ts";

// A paused run does no hosted work, so it frees its platform slot. An accepted
// budget resume takes the slot again before the provider confirms it.
export const HOSTED_RUN_COUNT_SQL = `SELECT count(*)::int AS count FROM lux_records WHERE kind='run' AND ${NATIVE_RUN_SQL} AND data->>'state' NOT IN ('completed','stopped','failed') AND NOT (data->>'state'='blocked' AND data->>'completedAt' IS NOT NULL) AND NOT (data->>'state'='paused' AND data->>'budgetResume' IS NULL)`;
export async function hostedRunCount(store: PostgresStore) {
  return Number((await store.query(HOSTED_RUN_COUNT_SQL)).rows[0].count);
}

export async function lockHostedAdmission(store: PostgresStore) {
  await store.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('lux-global-admission',0))",
  );
}

export async function requireHostedCapacity(store: PostgresStore) {
  requireHostedPlace(await platformLimits(store), await hostedRunCount(store));
}

export function requireHostedPlace(
  { concurrentRuns }: Pick<PlatformLimits, "concurrentRuns">,
  running: number,
) {
  if (running >= concurrentRuns)
    throw new AdmissionCapacityError(
      "hosted_capacity",
      "Hosted agent capacity is full. Try again later.",
    );
}
