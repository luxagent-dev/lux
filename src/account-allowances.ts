import { identityKind, isPersonOwner, personId } from "./identity.ts";
import { MANAGED_BROWSER_PRICE } from "./managed-browser-price.ts";
import { DEFAULT_ACCOUNT_LIMITS } from "./pricing.ts";
import { modelProvider } from "./models.ts";
import { runFinished } from "./run-transitions.ts";
import type { Run } from "./domain.ts";
import { ensure, UserError } from "./domain.ts";
import { PostgresStore } from "./postgres.ts";
import { runCost, workerEstimate, LOCAL_WORKER_PRICE } from "./costs.ts";

import { allowanceChangeSchema } from "./allowance-inputs.ts";
export {
  allowanceSchema,
  allowanceChangeSchema,
  costReconciliationSchema,
} from "./allowance-inputs.ts";

// Operators see server health and logs and change account allowances. On a
// self-hosted server the owner from its settings runs the server, so they are
// its only operator.
export function isOperator(owner: string) {
  const id = personId(owner);
  if (!id) return false;
  if (identityKind() === "local") return id === "owner";
  return (process.env.LUX_OPERATOR_USER_IDS || "")
    .split(",")
    .map((v) => v.trim())
    .includes(id);
}

export async function accountLimits(store: PostgresStore) {
  const {
    rows: [row],
  } = await store.query(
    `SELECT
    COALESCE(a.concurrent_runs,$3::int) AS allowed_concurrent_runs,
    COALESCE(a.monthly_cents,$2::int) AS allowed_monthly_cents,
    LEAST(COALESCE(l.concurrent_runs,$3::int),COALESCE(a.concurrent_runs,$3::int)) AS concurrent_runs,
    LEAST(COALESCE(l.monthly_cents,$2::int),COALESCE(a.monthly_cents,$2::int)) AS monthly_cents
    FROM (VALUES ($1::text)) AS account(owner)
    LEFT JOIN lux_limits l USING(owner) LEFT JOIN lux_allowances a USING(owner)`,
    [
      store.owner,
      DEFAULT_ACCOUNT_LIMITS.monthlyCents,
      DEFAULT_ACCOUNT_LIMITS.concurrentRuns,
    ],
  );
  return row! as {
    concurrent_runs: number;
    monthly_cents: number;
    allowed_concurrent_runs: number;
    allowed_monthly_cents: number;
  };
}

export class AllowanceError extends UserError {
  constructor(message: string) {
    super(message, 429);
  }
}

// Call under the account and hosted admission locks. An increase stays in
// the original reservation month so settlement adjusts those same ledger rows.
export async function reserveMonthlyAllowance(
  store: PostgresStore,
  cents: number,
  accountLimit: number,
  reservationMonth?: string,
) {
  const globalLimit = Number(process.env.LUX_MONTHLY_CENTS || 100000);
  ensure(
    Number.isInteger(globalLimit) && globalLimit > 0,
    "Invalid global spending limit.",
    503,
  );
  async function reserve(owner: string, limit: number, message: string) {
    if (cents > limit) throw new AllowanceError(message);
    const result = reservationMonth
      ? await store.query(
          "UPDATE lux_usage SET cents=cents+$2 WHERE owner=$1 AND month=$4::date AND cents+$2<=$3 RETURNING cents",
          [owner, cents, limit, reservationMonth],
        )
      : await store.query(
          "INSERT INTO lux_usage(owner,month,cents) VALUES($1,date_trunc('month',now() AT TIME ZONE 'UTC')::date,$2) ON CONFLICT(owner,month) DO UPDATE SET cents=lux_usage.cents+EXCLUDED.cents WHERE lux_usage.cents+EXCLUDED.cents<=$3 RETURNING cents",
          [owner, cents, limit],
        );
    if (result.rowCount !== 1) throw new AllowanceError(message);
    return result;
  }
  const globalUsage = await reserve(
    "__platform__",
    globalLimit,
    "The platform has reached its monthly spending limit.",
  );
  const usage = await reserve(
    store.owner,
    accountLimit,
    "This run's cost limit is more than the rest of your monthly spending limit.",
  );
  return { usage, globalUsage, globalLimit };
}

// A continuation reserves only what remains of the total after earlier
// attempts were settled. Count those charges when checking total coverage.
export async function runBudgetReservation(store: PostgresStore, run: Run) {
  const {
    rows: [row],
  } = await store.query(
    `SELECT r.month::text AS month, r.reserved_cents,
      (SELECT COALESCE(sum(p.charged_cents),0)::int FROM lux_reservations p
       WHERE p.owner=r.owner AND p.run_id=r.run_id AND p.settled_at IS NOT NULL) AS charged_cents
    FROM lux_reservations r
    WHERE r.owner=$1 AND r.run_id=$2 AND r.attempt_id=$3 AND r.settled_at IS NULL`,
    [store.owner, run.id, run.sessionAttempt],
  );
  return row
    ? {
        month: row.month as string,
        coveredCents: Number(row.reserved_cents) + Number(row.charged_cents),
      }
    : undefined;
}

export async function changeAllowance(
  store: PostgresStore,
  actor: string,
  input: unknown,
) {
  const value = allowanceChangeSchema.parse(input);
  ensure(
    isPersonOwner(store.owner) || /^workspace:[a-f0-9-]{36}$/.test(store.owner),
    "Use a stable user or workspace ID.",
  );
  ensure(
    actor.length > 0 && actor.length < 200,
    "Operator identity is required.",
  );
  return store.transaction(async () => {
    const previous = await accountLimits(store);
    await store.query(
      `INSERT INTO lux_allowances(owner,concurrent_runs,monthly_cents)
      VALUES($1,$2,$3) ON CONFLICT(owner) DO UPDATE SET
      concurrent_runs=EXCLUDED.concurrent_runs,monthly_cents=EXCLUDED.monthly_cents`,
      [store.owner, value.concurrentRuns, value.monthlyCents],
    );
    await store.query(
      `INSERT INTO lux_limits(owner,concurrent_runs,monthly_cents)
      VALUES($1,$2,$3) ON CONFLICT(owner) DO UPDATE SET
      concurrent_runs=CASE WHEN $4 THEN $2 ELSE LEAST(lux_limits.concurrent_runs,$2) END,
      monthly_cents=CASE WHEN $4 THEN $3 ELSE LEAST(lux_limits.monthly_cents,$3) END`,
      [
        store.owner,
        value.applyToUserLimits
          ? value.concurrentRuns
          : Math.min(previous.concurrent_runs, value.concurrentRuns),
        value.applyToUserLimits
          ? value.monthlyCents
          : Math.min(previous.monthly_cents, value.monthlyCents),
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
  cents: number,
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
          : LOCAL_WORKER_PRICE;
  await store.query(
    `INSERT INTO lux_reservations
      (attempt_id,run_id,owner,month,reserved_minutes,reserved_cents,worker_region,worker_app,
       worker_size,worker_price_version,worker_nanos_per_second,worker_estimated_usd_micros)
    VALUES($1,$2,$3,date_trunc('month',now() AT TIME ZONE 'UTC')::date,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      attemptId,
      runId,
      store.owner,
      minutes,
      cents,
      price.region,
      null,
      price.size,
      price.version,
      price.nanos,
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
        run?.sessionAttempt === attemptId &&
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
    // A hosted sandbox can end before the rest of its run's cleanup.
    if (!job) stoppedAt = reservation.machine_stopped_at || stoppedAt;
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
    const chargedCents = await attemptCents(store, runId, attemptId);
    const adjustment = chargedCents - reservation.reserved_cents;
    // Same lock order as admission: account lock, then platform ledger, then account ledger.
    for (const owner of ["__platform__", store.owner]) {
      const changed = await store.query(
        `UPDATE lux_usage SET cents=cents+$3
        WHERE owner=$1 AND month=$2 AND cents+$3>=0 RETURNING cents`,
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
         worker_estimated_usd_micros=$4,charged_cents=$5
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
        chargedCents,
      ],
    );
  });
}

// An attempt is charged the run's recorded cost less what earlier attempts of
// the same run were charged, so continuations never charge a cost twice.
async function attemptCents(
  store: PostgresStore,
  runId: string,
  attemptId: string,
) {
  const {
    rows: [record],
  } = await store.query(
    "SELECT data FROM lux_records WHERE owner=$1 AND kind='run' AND id=$2",
    [store.owner, runId],
  );
  if (!record) return 0;
  const run: Run = { ...record.data, id: runId };
  const cost = await runCost(store, run);
  const {
    rows: [earlier],
  } = await store.query(
    `SELECT COALESCE(sum(charged_cents),0)::int AS cents FROM lux_reservations
    WHERE owner=$1 AND run_id=$2 AND attempt_id<>$3 AND settled_at IS NOT NULL`,
    [store.owner, runId, attemptId],
  );
  return Math.max(
    0,
    Math.ceil(cost.totalEstimatedMicros / 10000) - earlier.cents,
  );
}
