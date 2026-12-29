import { ensure } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { DEFAULT_PLATFORM_LIMITS } from "./pricing.ts";

type Database = Pick<PostgresStore, "query">;

// The owner of every record about Lux as a whole.
export const PLATFORM_OWNER = "__platform__";

export type PlatformLimits = {
  // Hosted runs that may work at the same time.
  concurrentRuns: number;
  // What all runs may cost in a calendar month, UTC. Counts running runs at
  // their full cost limit, and runs that use the customer's own provider key.
  monthlyCents: number;
  // What runs paid with Lux credits may cost in any 24 hours.
  dailyCreditCents: number;
};

function setting(name: string, fallback: number) {
  const value = Number(process.env[name] || fallback);
  ensure(
    Number.isSafeInteger(value) && value > 0,
    `${name} must be a whole number above 0.`,
    503,
  );
  return value;
}

// A value saved in /admin wins over the server setting, so a change needs no
// release.
export async function platformLimits(store: Database): Promise<PlatformLimits> {
  const saved = (
    await store.query(
      `SELECT concurrent_runs,monthly_cents,daily_credit_cents
       FROM lux_platform_limits WHERE owner=$1`,
      [PLATFORM_OWNER],
    )
  ).rows[0];
  return {
    concurrentRuns:
      saved?.concurrent_runs ?? DEFAULT_PLATFORM_LIMITS.concurrentRuns,
    monthlyCents:
      saved?.monthly_cents ??
      setting("LUX_MONTHLY_CENTS", DEFAULT_PLATFORM_LIMITS.monthlyCents),
    dailyCreditCents:
      saved?.daily_credit_cents ??
      setting(
        "LUX_HOSTED_DAILY_LIMIT_CENTS",
        DEFAULT_PLATFORM_LIMITS.dailyCreditCents,
      ),
  };
}

// What an account has spent this month, plus what its running runs may still
// spend. The platform is an account too.
export async function monthlyCommittedCents(
  store: Database,
  owner: string,
): Promise<number> {
  const { rows } = await store.query(
    `SELECT cents FROM lux_usage
     WHERE owner=$1 AND month=date_trunc('month',now() AT TIME ZONE 'UTC')::date`,
    [owner],
  );
  return rows[0]?.cents ?? 0;
}

// The same for runs paid with Lux credits, over the last 24 hours.
export async function dailyCreditMicros(store: Database) {
  const { rows } = await store.query(
    `SELECT COALESCE(sum(COALESCE(charged_usd_micros,reserved_usd_micros)
       +uncovered_usd_micros),0)::bigint AS micros
     FROM lux_prepaid_reservations WHERE created_at > now()-interval '24 hours'`,
  );
  return Number(rows[0].micros);
}
