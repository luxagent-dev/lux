import { randomUUID } from "node:crypto";
import { MODEL, UserError, ensure } from "./domain.ts";
import { modelProvider, PROVIDERS } from "./models.ts";
import type { Run, PaymentMethod } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { workerCharge } from "./costs.ts";
import { coverBudgetOverrun } from "./billing.ts";
import { HOSTED_MARKUP_PERCENT } from "./pricing.ts";
import { DELIVERY_ATTEMPTS, DELIVERY_RETRY_SECONDS } from "./delivery-retry.ts";
import { log } from "./operational-logs.ts";
import { runCostLimit } from "./run-limits.ts";

// Lux credits run only on providers whose sessions stop at a spending limit
// partway through a turn. OpenAI's session limit applies between turns, and
// one Lux test is usually one long turn, so OpenAI is not on this list.
export const hostedCreditKey = (provider: string) =>
  provider === "anthropic"
    ? process.env.LUX_HOSTED_ANTHROPIC_API_KEY || undefined
    : undefined;
// Lux credits are on exactly when Lux has its own key for a credit provider.
export const hostedCreditsEnabled = () => Boolean(hostedCreditKey("anthropic"));

export function creditUnavailableReason(model?: string) {
  if (!hostedCreditsEnabled())
    return "Lux credits are unavailable. Use your own provider key.";
  const provider = modelProvider(model);
  if (!hostedCreditKey(provider))
    return `Lux credits run ${PROVIDERS.anthropic} models. Choose a Claude model or use your own ${PROVIDERS[provider]} key.`;
}

export function selectedPaymentMethod(
  method?: PaymentMethod,
  model?: string,
): PaymentMethod {
  const selected = method ?? "customer_key";
  if (selected === "prepaid") {
    const reason = creditUnavailableReason(model);
    if (reason) throw new UserError(reason, 409);
  }
  return selected;
}
/** Refuses a schedule that Lux credits can't pay for. */
export function requireSchedulePayment(agent: {
  schedulePaymentMethod?: PaymentMethod;
  model?: string;
  execution?: string;
}) {
  if (agent.schedulePaymentMethod !== "prepaid") return;
  selectedPaymentMethod("prepaid", agent.model);
  ensure(agent.execution !== "local_worker", CREDITS_NEED_HOSTED, 409);
}
export const CREDITS_NEED_HOSTED =
  "Lux credits run in the hosted sandbox. Use your own key for a local worker.";
export const PREPAID_MARKUP_PERCENT = HOSTED_MARKUP_PERCENT;
// Credits pay the provider before markup. Keep a small margin under the
// customer's limit, because the provider stops a few steps after its limit.
export function providerBudgetCents(maxCostCents: number) {
  return Math.max(
    1,
    Math.floor((maxCostCents * 100) / (100 + PREPAID_MARKUP_PERCENT)),
  );
}
// The part of a run's limit that the provider may charge.
export const providerLimitCents = (run: Run) =>
  runBillingMode(run) === "prepaid"
    ? providerBudgetCents(runCostLimit(run))
    : runCostLimit(run);
export const runBillingMode = (run: Run) =>
  run.billing?.mode || (run.prepaidBudgetCents ? "prepaid" : "customer_key");
export const runMarkupPercent = (run: Run) =>
  run.billing?.markupPercent ??
  (run.prepaidBudgetCents ? PREPAID_MARKUP_PERCENT : 0);

export async function availableCreditMicros(store: PostgresStore) {
  const result = await store.query(
    "SELECT available_usd_micros FROM lux_prepaid_accounts WHERE owner=$1",
    [store.owner],
  );
  return Number(result.rows[0]?.available_usd_micros || 0);
}

export async function reservePrepaid(store: PostgresStore, run: Run) {
  if (
    runBillingMode(run) !== "prepaid" ||
    (run.fixCheck && !run.billing?.usageVersion)
  )
    return run;
  // agentSchema limits maxCostCents to 1-100000; older snapshots may omit it.
  const budget = run.snapshot.agent.maxCostCents || 100;
  const markup = run.billing?.budgetIncludesMarkup ? 0 : runMarkupPercent(run);
  const reserved = Math.ceil((budget * 10000 * (100 + markup)) / 100);
  // A platform-wide daily ceiling on credit-funded work, so a bug or abuse
  // cannot run up Lux's provider bill. Callers hold the global admission lock.
  const dailyCents = Number(process.env.LUX_HOSTED_DAILY_LIMIT_CENTS || 5000);
  ensure(
    Number.isSafeInteger(dailyCents) && dailyCents > 0,
    "Invalid daily credit limit.",
    503,
  );
  const today = await store.query(
    `SELECT COALESCE(sum(COALESCE(charged_usd_micros,reserved_usd_micros)
       +uncovered_usd_micros),0)::bigint AS micros
     FROM lux_prepaid_reservations WHERE created_at > now()-interval '24 hours'`,
  );
  ensure(
    Number(today.rows[0].micros) + reserved <= dailyCents * 10000,
    "Lux credits have reached today's limit. Try again later or use your own provider key.",
    503,
  );
  const result = await store.query(
    `UPDATE lux_prepaid_accounts SET available_usd_micros=available_usd_micros-$2,
       updated_at=now()
     WHERE owner=$1 AND metronome_customer_id IS NOT NULL
       AND metronome_contract_id IS NOT NULL
       AND NOT payment_blocked AND available_usd_micros >= $2 RETURNING owner`,
    [store.owner, reserved],
  );
  ensure(
    result.rowCount === 1,
    "Add prepaid credits before starting a run.",
    402,
  );
  await store.query(
    `INSERT INTO lux_prepaid_reservations(run_id,owner,reserved_usd_micros)
     VALUES($1,$2,$3)`,
    [run.id, store.owner, reserved],
  );
  return store.update("run", run.id, { prepaidBudgetCents: budget });
}

type UsageRow = {
  session_id: string;
  turn_id: string;
  state: string;
  model: string;
  input_tokens: string | null;
  cached_input_tokens: string | null;
  output_tokens: string | null;
  estimated_usd_micros: string | null;
};

function billableSession(rows: UsageRow[], model: string) {
  const complete = rows.filter((row) => row.state === "estimated");
  const session = complete.find((row) => row.turn_id === "__session__");
  if (!session && rows.some((row) => row.state !== "estimated")) return null;
  const turns = complete.filter((row) => row.turn_id !== "__session__");
  const turnCost = turns.reduce(
    (sum, row) => sum + Number(row.estimated_usd_micros),
    0,
  );
  const chosen =
    session && Number(session.estimated_usd_micros) >= turnCost
      ? [session]
      : turns;
  if (!chosen.length) return null;
  ensure(
    chosen.every((row) => row.model === model),
    "Model price changed during a prepaid run.",
    503,
  );
  const total = (
    key:
      | "input_tokens"
      | "cached_input_tokens"
      | "output_tokens"
      | "estimated_usd_micros",
  ) => chosen.reduce((sum, row) => sum + Number(row[key] || 0), 0);
  const input = total("input_tokens");
  const cached = total("cached_input_tokens");
  const output = total("output_tokens");
  ensure(cached <= input, "Provider usage is invalid.", 502);
  return {
    costMicros: total("estimated_usd_micros"),
    inputTokens: input - cached,
    cachedInputTokens: cached,
    outputTokens: output,
  };
}

export async function settlePrepaid(store: PostgresStore, run: Run) {
  if (
    runBillingMode(run) !== "prepaid" ||
    (run.fixCheck && !run.billing?.usageVersion)
  )
    return;
  await store.transaction(async () => {
    const reservation = (
      await store.query(
        `SELECT reserved_usd_micros,settled_at FROM lux_prepaid_reservations
         WHERE owner=$1 AND run_id=$2 FOR UPDATE`,
        [store.owner, run.id],
      )
    ).rows[0];
    if (!reservation || reservation.settled_at) return;
    const sessions = await store.query(
      "SELECT session_id,closed FROM lux_sessions WHERE owner=$1 AND run_id=$2",
      [store.owner, run.id],
    );
    if (run.sessionCreating || sessions.rows.some((row) => !row.closed)) return;
    const account = (
      await store.query(
        `SELECT metronome_customer_id,available_usd_micros FROM lux_prepaid_accounts
         WHERE owner=$1 FOR UPDATE`,
        [store.owner],
      )
    ).rows[0];
    ensure(
      account?.metronome_customer_id,
      "Billing account is unavailable.",
      503,
    );
    const usage = await store.query(
      `SELECT session_id,turn_id,state,model,input_tokens,cached_input_tokens,
         output_tokens,estimated_usd_micros FROM lux_model_usage
       WHERE owner=$1 AND run_id=$2 ORDER BY session_id,turn_id`,
      [store.owner, run.id],
    );
    const billable = sessions.rows.map((session) =>
      billableSession(
        (usage.rows as UsageRow[]).filter(
          (row) => row.session_id === session.session_id,
        ),
        run.model || MODEL,
      ),
    );
    if (billable.some((item) => !item)) {
      await store.query(
        "UPDATE lux_prepaid_reservations SET metering_unknown=true WHERE owner=$1 AND run_id=$2",
        [store.owner, run.id],
      );
      return;
    }
    const funded = Boolean(run.billing?.usageVersion);
    let infrastructure = 0;
    if (funded) {
      const pending = await store.query(
        "SELECT 1 FROM lux_funded_requests WHERE owner=$1 AND run_id=$2 AND state='pending' LIMIT 1",
        [store.owner, run.id],
      );
      const workers = await store.query(
        "SELECT worker_estimated_usd_micros,settled_at FROM lux_reservations WHERE owner=$1 AND run_id=$2",
        [store.owner, run.id],
      );
      if (
        pending.rowCount ||
        !workers.rowCount ||
        workers.rows.some(
          (row) => !row.settled_at || row.worker_estimated_usd_micros === null,
        )
      )
        return;
      infrastructure = workers.rows.reduce(
        (sum, row) => sum + Number(row.worker_estimated_usd_micros),
        0,
      );
    }
    let charged = funded ? workerCharge(run, infrastructure) : 0;
    for (const [index, session] of sessions.rows.entries()) {
      const item = billable[index]!;
      charged += Math.ceil(
        (item.costMicros * (100 + runMarkupPercent(run))) / 100,
      );
      if (funded) continue;
      const transactionId = randomUUID();
      await store.query(
        `INSERT INTO lux_metronome_usage_events
          (transaction_id,owner,run_id,session_id,event)
         VALUES($1,$2,$3,$4,$5) ON CONFLICT(session_id) DO NOTHING`,
        [
          transactionId,
          store.owner,
          run.id,
          session.session_id,
          {
            transaction_id: transactionId,
            timestamp: new Date().toISOString(),
            customer_id: account.metronome_customer_id,
            event_type: "token-billing",
            properties: {
              model: `openai/${run.model || MODEL}`,
              provider: "openai",
              input_tokens: item.inputTokens,
              cached_input_tokens: item.cachedInputTokens,
              output_tokens: item.outputTokens,
              cached_write_tokens: 0,
            },
          },
        ],
      );
    }
    ensure(Number.isSafeInteger(charged), "Provider usage is too large.", 502);
    const reserved = Number(reservation.reserved_usd_micros);
    const overrun =
      run.billing?.usageVersion !== 2 && run.billing?.budgetIncludesMarkup
        ? Math.max(0, charged - reserved)
        : 0;
    if (overrun) {
      // Lux covers work in flight when the managed session reaches its limit.
      if (!funded) await coverBudgetOverrun(store, run.id, overrun);
      charged = reserved;
    }
    if (funded) {
      ensure(
        charged <= reserved,
        "Usage exceeded its funded limit. Keep the reservation for review.",
        503,
      );
      // Submit one all-usage charge instead of token-only events.
      const transactionId = randomUUID();
      await store.query(
        `INSERT INTO lux_metronome_usage_events(transaction_id,owner,run_id,session_id,event) VALUES($1,$2,$3,$4,$5) ON CONFLICT(session_id) DO NOTHING`,
        [
          transactionId,
          store.owner,
          run.id,
          `usage:${run.id}`,
          {
            transaction_id: transactionId,
            timestamp: new Date().toISOString(),
            customer_id: account.metronome_customer_id,
            event_type: "lux-usage-v2",
            properties: {
              charged_usd_micros: charged,
              run_id: run.id,
              markup_percent: runMarkupPercent(run),
            },
          },
        ],
      );
    }
    const adjustment = reserved - charged;
    const balance = Number(account.available_usd_micros);
    const covered = Math.max(-balance, adjustment);
    await store.query(
      `UPDATE lux_prepaid_accounts
       SET available_usd_micros=available_usd_micros+$2,updated_at=now()
       WHERE owner=$1`,
      [store.owner, covered],
    );
    await store.query(
      `UPDATE lux_prepaid_reservations SET charged_usd_micros=$3,
        uncovered_usd_micros=$4,metering_unknown=$5,settled_at=now()
       WHERE owner=$1 AND run_id=$2`,
      [
        store.owner,
        run.id,
        charged,
        overrun + Math.max(0, -adjustment - balance),
        false,
      ],
    );
  });
}

// A usage event is pending until Metronome accepts it (delivered) or its last
// allowed attempt fails (failed). Each attempt first moves the event's next
// attempt to its retry time, so an attempt cut short is retried later rather
// than at once. One event's failure does not delay others. Metronome ignores a
// repeated transaction_id, so a retry cannot double-charge.
export async function deliverPrepaidUsage(store: PostgresStore, limit = 3) {
  await store.query(
    `UPDATE lux_metronome_usage_events SET status='failed',
       last_error=COALESCE(last_error,$2)
     WHERE status='pending' AND attempts>=$1 AND next_attempt_at<=now()`,
    [
      DELIVERY_ATTEMPTS,
      `Delivery stopped after ${DELIVERY_ATTEMPTS} attempts.`,
    ],
  );
  for (let index = 0; index < limit; index++) {
    const claimed = await store.query(
      `WITH due AS (
         SELECT transaction_id FROM lux_metronome_usage_events
         WHERE status='pending' AND attempts<$1 AND next_attempt_at<=now()
         ORDER BY next_attempt_at,created_at
         FOR UPDATE SKIP LOCKED LIMIT 1
       )
       UPDATE lux_metronome_usage_events e SET attempts=e.attempts+1,
         next_attempt_at=now()+make_interval(secs=>($2::int[])[e.attempts+1])
       FROM due WHERE e.transaction_id=due.transaction_id
       RETURNING e.transaction_id,e.event,e.attempts`,
      [DELIVERY_ATTEMPTS, DELIVERY_RETRY_SECONDS],
    );
    const row = claimed.rows[0];
    if (!row) return;
    let error: string | undefined;
    let cause: unknown;
    if (!process.env.METRONOME_API_TOKEN)
      error = "Metronome is not configured.";
    else
      try {
        const response = await fetch("https://api.metronome.com/v1/ingest", {
          method: "POST",
          headers: {
            authorization: `Bearer ${process.env.METRONOME_API_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify([row.event]),
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) error = `Metronome returned HTTP ${response.status}.`;
      } catch (failure) {
        error = "Metronome could not be reached.";
        cause = failure;
      }
    if (!error) {
      await store.query(
        `UPDATE lux_metronome_usage_events
         SET status='delivered',delivered_at=now(),last_error=NULL
         WHERE transaction_id=$1 AND status='pending'`,
        [row.transaction_id],
      );
      continue;
    }
    const final = row.attempts >= DELIVERY_ATTEMPTS;
    await store.query(
      `UPDATE lux_metronome_usage_events SET last_error=$2,
         status=CASE WHEN $3 THEN 'failed' ELSE status END
       WHERE transaction_id=$1 AND status='pending'`,
      [row.transaction_id, error, final],
    );
    log.error(
      final
        ? "Metronome usage delivery stopped."
        : "Metronome usage delivery needs another attempt.",
      row.transaction_id,
      error,
      ...(cause ? [cause] : []),
    );
  }
}
