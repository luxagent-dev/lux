import { randomUUID } from "node:crypto";
import { MODEL, ensure } from "./domain.ts";
import type { Run, PaymentMethod } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { workerEstimate, workerPrice, workerCharge } from "./costs.ts";
import { coverBudgetOverrun } from "./billing.ts";

export const prepaidMode = () => process.env.LUX_BILLING_MODE === "prepaid";
export const PREPAID_RUN_UNAVAILABLE =
  "Prepaid runs are unavailable because Lux cannot enforce a hard spending limit.";

export function requirePrepaidRunAvailability(method: PaymentMethod) {
  ensure(method !== "prepaid", PREPAID_RUN_UNAVAILABLE, 409);
}

export function selectedPaymentMethod(method?: PaymentMethod): PaymentMethod {
  const selected = method ?? (prepaidMode() ? "prepaid" : "customer_key");
  ensure(
    !prepaidMode() || selected === "prepaid",
    "Use prepaid credits to pay for Lux usage.",
    409,
  );
  ensure(
    selected !== "prepaid" || prepaidMode(),
    "Lux credits are unavailable.",
    409,
  );
  return selected;
}
export const PREPAID_MARKUP_PERCENT = 30;
export function fundedRunMinutes(requested: number, budgetCents = 100) {
  const price = workerPrice();
  ensure(price, "Worker price is unavailable.", 503);
  if (!price.nanos) return requested;
  // Keep at least three quarters of the customer budget for model work.
  const minutes = Math.min(
    requested,
    Math.floor(
      (budgetCents * 10000 * 0.25) /
        ((((1 + PREPAID_MARKUP_PERCENT / 100) * price.nanos) / 1000) * 60),
    ) - 10,
  );
  ensure(
    minutes >= 1,
    "Increase the prepaid budget to fund worker time and cleanup.",
    402,
  );
  return minutes;
}
export const runBillingMode = (run: Run) =>
  run.billing?.mode || (run.prepaidBudgetCents ? "prepaid" : "customer_key");
export const runMarkupPercent = (run: Run) =>
  run.billing?.markupPercent ??
  (run.prepaidBudgetCents ? PREPAID_MARKUP_PERCENT : 0);

export function prepaidBudgetCents(requested: number | undefined) {
  const cents = requested || 100;
  ensure(Number.isSafeInteger(cents) && cents > 0, "Invalid run cost limit.");
  return cents;
}

export function prepaidReserveMicros(
  requestedCents: number | undefined,
  markupPercent = PREPAID_MARKUP_PERCENT,
) {
  const reserved = Math.ceil(
    (prepaidBudgetCents(requestedCents) * 10000 * (100 + markupPercent)) / 100,
  );
  ensure(Number.isSafeInteger(reserved), "Run cost limit is too large.");
  return reserved;
}

export async function reservePrepaid(store: PostgresStore, run: Run) {
  if (
    runBillingMode(run) !== "prepaid" ||
    (run.fixCheck && !run.billing?.usageVersion)
  )
    return run;
  const budget = prepaidBudgetCents(run.snapshot.agent.maxCostCents);
  const reserved = prepaidReserveMicros(
    budget,
    run.billing?.budgetIncludesMarkup ? 0 : runMarkupPercent(run),
  );
  if (run.billing?.usageVersion) {
    const price = workerPrice();
    ensure(price, "Worker price is unavailable.", 503);
    const maximum = workerEstimate(
      new Date(0),
      new Date((run.snapshot.agent.maxMinutes + 10) * 60000),
      price.nanos,
    )!;
    ensure(
      Math.ceil((maximum * (100 + runMarkupPercent(run))) / 100) <= reserved,
      "The prepaid budget cannot fund the requested worker time and cleanup. Reduce the time limit or increase the budget.",
      402,
    );
  }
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

export async function deliverPrepaidUsage(store: PostgresStore) {
  const pending = await store.query(
    `SELECT transaction_id,event FROM lux_metronome_usage_events
     WHERE delivered_at IS NULL ORDER BY created_at LIMIT 3`,
  );
  if (!pending.rowCount) return;
  ensure(process.env.METRONOME_API_TOKEN, "Metronome is unavailable.", 503);
  for (const row of pending.rows) {
    const response = await fetch("https://api.metronome.com/v1/ingest", {
      method: "POST",
      headers: {
        authorization: `Bearer ${process.env.METRONOME_API_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify([row.event]),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok)
      throw new Error(`Metronome usage delivery failed: ${response.status}`);
    await store.query(
      `UPDATE lux_metronome_usage_events SET delivered_at=now()
       WHERE transaction_id=$1 AND delivered_at IS NULL`,
      [row.transaction_id],
    );
  }
}
