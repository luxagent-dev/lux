import { MANAGED_BROWSER_PRICE } from "./managed-browser-price.ts";
import { DEFAULT_ACCOUNT_LIMITS } from "./pricing.ts";
import { modelProvider } from "./models.ts";
import { runFinished } from "./run-transitions.ts";
import { z } from "zod";
import type { Run } from "./domain.ts";
import { ensure } from "./domain.ts";
import { PostgresStore } from "./postgres.ts";
import { workerEstimate, workerPrice } from "./costs.ts";

export const allowanceSchema = z
  .object({
    concurrentRuns: z.number().int().min(1).max(20),
    monthlyMinutes: z.number().int().min(1).max(1000000),
  })
  .strict();

export const costReconciliationSchema = z
  .object({
    provider: z.enum(["fly", "openai"]),
    periodStart: z.iso.date(),
    periodEnd: z.iso.date(),
    scope: z.string().trim().min(1).max(200),
    actualUsdMicros: z.number().int().min(0).max(1000000000000),
    source: z.string().trim().min(1).max(500),
  })
  .strict();

export const allowanceChangeSchema = allowanceSchema.extend({
  reason: z.string().trim().min(1).max(1000),
  applyToUserLimits: z.boolean().default(false),
});

export function isOperator(owner: string) {
  return (
    /^clerk:user_[A-Za-z0-9_-]+$/.test(owner) &&
    (process.env.LUX_OPERATOR_USER_IDS || "")
      .split(",")
      .map((v) => v.trim())
      .includes(owner.slice(6))
  );
}

export async function accountLimits(store: PostgresStore) {
  const {
    rows: [row],
  } = await store.query(
    `SELECT
    COALESCE(a.concurrent_runs,$3::int) AS allowed_concurrent_runs,
    COALESCE(a.monthly_minutes,$2::int) AS allowed_monthly_minutes,
    LEAST(COALESCE(l.concurrent_runs,$3::int),COALESCE(a.concurrent_runs,$3::int)) AS concurrent_runs,
    LEAST(COALESCE(l.monthly_minutes,$2::int),COALESCE(a.monthly_minutes,$2::int)) AS monthly_minutes
    FROM (VALUES ($1::text)) AS account(owner)
    LEFT JOIN lux_limits l USING(owner) LEFT JOIN lux_allowances a USING(owner)`,
    [
      store.owner,
      DEFAULT_ACCOUNT_LIMITS.monthlyMinutes,
      DEFAULT_ACCOUNT_LIMITS.concurrentRuns,
    ],
  );
  return row! as {
    concurrent_runs: number;
    monthly_minutes: number;
    allowed_concurrent_runs: number;
    allowed_monthly_minutes: number;
  };
}

export async function changeAllowance(
  store: PostgresStore,
  actor: string,
  input: unknown,
) {
  const value = allowanceChangeSchema.parse(input);
  ensure(
    /^clerk:user_[A-Za-z0-9_-]+$/.test(store.owner),
    "Use a stable Clerk user ID.",
  );
  ensure(
    actor.length > 0 && actor.length < 200,
    "Operator identity is required.",
  );
  return store.transaction(async () => {
    const previous = await accountLimits(store);
    await store.query(
      `INSERT INTO lux_allowances(owner,concurrent_runs,monthly_minutes)
      VALUES($1,$2,$3) ON CONFLICT(owner) DO UPDATE SET
      concurrent_runs=EXCLUDED.concurrent_runs,monthly_minutes=EXCLUDED.monthly_minutes`,
      [store.owner, value.concurrentRuns, value.monthlyMinutes],
    );
    await store.query(
      `INSERT INTO lux_limits(owner,concurrent_runs,monthly_minutes)
      VALUES($1,$2,$3) ON CONFLICT(owner) DO UPDATE SET
      concurrent_runs=CASE WHEN $4 THEN $2 ELSE LEAST(lux_limits.concurrent_runs,$2) END,
      monthly_minutes=CASE WHEN $4 THEN $3 ELSE LEAST(lux_limits.monthly_minutes,$3) END`,
      [
        store.owner,
        value.applyToUserLimits
          ? value.concurrentRuns
          : Math.min(previous.concurrent_runs, value.concurrentRuns),
        value.applyToUserLimits
          ? value.monthlyMinutes
          : Math.min(previous.monthly_minutes, value.monthlyMinutes),
        value.applyToUserLimits,
      ],
    );
    const next = await accountLimits(store);
    await store.query(
      `INSERT INTO lux_allowance_audit(owner,actor,reason,previous_value,new_value)
      VALUES($1,$2,$3,$4,$5)`,
      [store.owner, actor, value.reason, previous, next],
    );
    return next;
  });
}

export async function recordReservation(
  store: PostgresStore,
  runId: string,
  attemptId: string,
  minutes: number,
  execution: "worker" | "hosted" | "connector" = "worker",
) {
  const googleBrowser =
    execution === "hosted" &&
    modelProvider((await store.get("run", runId)).model) === "google";
  const price =
    execution === "connector"
      ? {
          region: "private",
          size: "customer-managed",
          version: "customer-managed-excluded",
          nanos: 0,
        }
      : googleBrowser
        ? MANAGED_BROWSER_PRICE
        : execution === "hosted"
          ? {
              region: modelProvider((await store.get("run", runId)).model),
              size: "small",
              version: "hosted-sandbox-separate",
              nanos: 0,
            }
          : workerPrice();
  await store.query(
    `INSERT INTO lux_reservations
      (attempt_id,run_id,owner,month,reserved_minutes,worker_region,worker_app,
       worker_size,worker_price_version,worker_nanos_per_second,worker_estimated_usd_micros)
    VALUES($1,$2,$3,date_trunc('month',now())::date,$4,$5,$6,$7,$8,$9,$10)`,
    [
      attemptId,
      runId,
      store.owner,
      minutes,
      price?.region ?? null,
      price &&
      !["local", "private", "openai", "anthropic", "google"].includes(
        price.region,
      )
        ? process.env.FLY_APP
        : null,
      price?.size ?? null,
      price?.version ?? null,
      price?.nanos ?? null,
      execution === "hosted" && !googleBrowser ? 0 : null,
    ],
  );
}

// Caller must confirm worker removal before retirement. Retries cannot refund twice.
export async function settleReservation(
  store: PostgresStore,
  runId: string,
  attemptId: string,
) {
  return store.transaction(async () => {
    const {
      rows: [job],
    } = await store.query(
      `SELECT * FROM lux_jobs
      WHERE owner=$1 AND run_id=$2 AND attempt_id=$3 FOR UPDATE`,
      [store.owner, runId, attemptId],
    );
    if (job)
      ensure(
        job.state === "retired",
        "Worker retirement must be confirmed before settling usage.",
        409,
      );
    let startedAt = job?.started_at;
    let stoppedAt = job?.compute_stopped_at;
    if (!job) {
      const record = await store.query(
        "SELECT data FROM lux_records WHERE owner=$1 AND kind='run' AND id=$2",
        [store.owner, runId],
      );
      const run = record.rows[0]?.data as Run | undefined;
      ensure(
        run &&
          run.sessionAttempt === attemptId &&
          run.snapshot.agent.mode === "vanilla" &&
          runFinished(run) &&
          !run.sessionCreating &&
          run.completedAt,
        "Worker retirement must be confirmed before settling usage.",
        409,
      );
      const open = await store.query(
        "SELECT 1 FROM lux_sessions WHERE owner=$1 AND run_id=$2 AND NOT closed LIMIT 1",
        [store.owner, runId],
      );
      ensure(
        !open.rowCount,
        "Hosted session cleanup must finish before settling usage.",
        409,
      );
      startedAt = run.sessionId ? run.vanillaStartedAt : null;
      stoppedAt = run.completedAt;
    }
    const {
      rows: [reservation],
    } = await store.query(
      `SELECT * FROM lux_reservations
      WHERE owner=$1 AND attempt_id=$2 AND settled_at IS NULL FOR UPDATE`,
      [store.owner, attemptId],
    );
    if (!reservation) return;
    ensure(
      reservation.run_id === runId,
      "Usage reservation belongs to another run.",
      409,
    );
    ensure(!startedAt || stoppedAt, "Worker end time is not confirmed.", 409);
    const charged = startedAt
      ? Math.max(
          0,
          Math.ceil(
            (new Date(stoppedAt).getTime() - new Date(startedAt).getTime()) /
              60000,
          ),
        )
      : 0;
    const adjustment = charged - reservation.reserved_minutes;
    // Same lock order as admission: account lock, then platform ledger, then account ledger.
    for (const owner of ["__platform__", store.owner]) {
      const changed = await store.query(
        `UPDATE lux_usage SET minutes=minutes+$3
        WHERE owner=$1 AND month=$2 AND minutes+$3>=0 RETURNING minutes`,
        [owner, reservation.month, adjustment],
      );
      ensure(
        changed.rowCount === 1,
        "Usage ledger needs operator review.",
        409,
      );
    }
    await store.query(
      `UPDATE lux_reservations SET charged_minutes=$3,settled_at=now(),
         worker_estimated_usd_micros=$4
      WHERE owner=$1 AND attempt_id=$2`,
      [
        store.owner,
        attemptId,
        charged,
        !job && reservation.worker_region !== "google"
          ? 0
          : reservation.machine_started_at
            ? workerEstimate(
                reservation.machine_started_at,
                reservation.machine_stopped_at || job?.compute_stopped_at,
                reservation.worker_nanos_per_second === null
                  ? null
                  : Number(reservation.worker_nanos_per_second),
              )
            : job?.started_at
              ? null
              : 0,
      ],
    );
  });
}
