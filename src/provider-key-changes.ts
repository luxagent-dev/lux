import { ensure, type Run } from "./domain.ts";
import { modelProvider, PROVIDERS, type ProviderId } from "./models.ts";
import { runBillingMode } from "./prepaid.ts";
import type { PostgresStore } from "./postgres.ts";

// Caller holds the account transaction, shared with admission. Adding a missing
// key or validating the same key cannot take credentials away from existing work.
export async function requireProviderKeyFree(
  store: PostgresStore,
  provider: ProviderId,
  current: string | null,
  next: string | null,
  keyId = "default",
) {
  if (!current || current === next) return;
  const usesKey = (run: Run | null) =>
    !run ||
    (modelProvider(run.model) === provider &&
      (run.providerKeyId || "default") === keyId &&
      (provider !== "openai" || runBillingMode(run) !== "prepaid"));
  const active = await store.active();
  const pending = await store.query(
    `SELECT DISTINCT run.data FROM (
      SELECT run_id FROM lux_sessions WHERE owner=$1 AND NOT closed
      UNION SELECT run_id FROM lux_jobs WHERE owner=$1 AND state<>'retired'
      UNION SELECT run_id FROM lux_provider_resources WHERE owner=$1 AND NOT closed
    ) pending LEFT JOIN lux_records run ON run.owner=$1 AND run.kind='run' AND run.id=pending.run_id`,
    [store.owner],
  );
  ensure(
    !active.some(usesKey) && !pending.rows.some((row) => usesKey(row.data)),
    `Stop ${PROVIDERS[provider]} runs and finish their cleanup before replacing or removing this key.`,
    409,
  );
}
