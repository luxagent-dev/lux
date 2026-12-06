// A pre-migration allocation fixture. New admissions never create these jobs.
// Retained worker tests exercise migration cleanup and the security of workers
// that were already running when native execution became the default.
import { randomBytes, randomUUID } from "node:crypto";
import type { PostgresStore } from "../src/postgres.ts";
import type { Run } from "../src/domain.ts";
import { digest, seal } from "../src/secrets.ts";
import { enqueue } from "../src/hosted-runs.ts";
import { defaultScope } from "../src/scope.ts";

// Legacy workers enforced path rules, strict browser scope and required
// cleanup, but new hosted admission refuses them. Admit work without them,
// then restore the agent so the legacy snapshot carries its saved limits.
export async function withoutHostedLimits<T>(
  store: PostgresStore,
  agentId: string,
  admit: () => Promise<T>,
) {
  const { rules, requireCleanup, strictBrowserScope } = await store.get(
    "agent",
    agentId,
  );
  await store.update("agent", agentId, {
    rules: defaultScope(),
    requireCleanup: false,
    strictBrowserScope: false,
  });
  try {
    return await admit();
  } finally {
    await store.update("agent", agentId, {
      rules,
      requireCleanup,
      strictBrowserScope,
    });
  }
}
export function enqueueHistorical(...args: Parameters<typeof enqueue>) {
  return withoutHostedLimits(args[0], args[1], () => enqueue(...args));
}
export async function historicalWorker(
  store: PostgresStore,
  run: Run,
  replace = false,
) {
  const exists = await store.query("SELECT 1 FROM lux_jobs WHERE run_id=$1", [
    run.id,
  ]);
  if (exists.rowCount && !replace) return run;
  if (exists.rowCount)
    await store.query(
      "DELETE FROM lux_jobs WHERE run_id=$1 AND state='retired'",
      [run.id],
    );
  const token = randomBytes(32).toString("base64url");
  const attempt = run.sessionAttempt || randomUUID();
  const agent = await store.get("agent", run.agentId);
  await store.query(
    "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,expires_at) VALUES($1,$2,$3,$4,$5,$6)",
    [
      run.id,
      store.owner,
      digest(token),
      seal(token, run.id),
      attempt,
      new Date(Date.now() + 15 * 60000),
    ],
  );
  await store.query(
    "UPDATE lux_reservations SET worker_region='iad',worker_app='fixture',worker_size='shared-cpu-2x-4096mb',worker_price_version='historical-fixture',worker_nanos_per_second=8570,worker_estimated_usd_micros=NULL WHERE owner=$1 AND run_id=$2",
    [store.owner, run.id],
  );
  return store.update("run", run.id, {
    execution: undefined,
    sessionAttempt: undefined,
    snapshot: {
      ...run.snapshot,
      agent: {
        ...agent,
        mode: agent.mode === "vanilla" ? "coverage" : agent.mode,
      },
    },
  });
}
