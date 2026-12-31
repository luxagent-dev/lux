import type { ApprovalFact } from "./action-approval-policy.ts";
import type { CustomerAccess } from "./customer-access.ts";
import { hostedRunCount, lockHostedAdmission } from "./hosted-capacity.ts";
import { ensure } from "./domain.ts";
import { personId } from "./identity.ts";
import { log } from "./operational-logs.ts";
import { requireOperator } from "./operator-access.ts";
import { admitOperator } from "./operator-admins.ts";
import {
  dailyCreditMicros,
  monthlyCommittedCents,
  PLATFORM_OWNER,
  platformLimits,
} from "./platform-limits.ts";
import {
  platformLimitChangeSchema,
  platformLimitNames,
  type PlatformLimit,
} from "./platform-limit-inputs.ts";
import { PostgresStore } from "./postgres.ts";
import { hostedCreditsEnabled } from "./prepaid.ts";
import { moneyText } from "./pricing.ts";
import { jsonBody } from "./request-body.ts";

const text = (name: PlatformLimit, value: number) =>
  name === "concurrentRuns" ? String(value) : moneyText(value);

type Use = { limit: number; used: number };
type LimitUse = {
  concurrentRuns: Use;
  monthlyCents: Use;
  // Null when this server doesn't sell Lux credits.
  dailyCreditCents: Use | null;
};

export async function platformLimitUse(
  store: PostgresStore,
): Promise<LimitUse> {
  const [limits, runs, cents, credits] = await Promise.all([
    platformLimits(store),
    hostedRunCount(store),
    monthlyCommittedCents(store, PLATFORM_OWNER),
    hostedCreditsEnabled() ? dailyCreditMicros(store) : null,
  ]);
  return {
    concurrentRuns: { limit: limits.concurrentRuns, used: runs },
    monthlyCents: { limit: limits.monthlyCents, used: cents },
    dailyCreditCents:
      credits === null
        ? null
        : {
            limit: limits.dailyCreditCents,
            used: Math.ceil(credits / 10000),
          },
  };
}

// One owner for "is a shared limit close?", so the overview, the Limits page
// and agents agree. Runs wait for a free place, so that limit never stops them.
export function platformLimitWarnings(use: LimitUse) {
  const reached: string[] = [];
  const close: string[] = [];
  const { concurrentRuns: runs, monthlyCents: month } = use;
  const day = use.dailyCreditCents;
  const spending = (item: Use, period: string, stops: string) => {
    const amount = `${moneyText(item.used)} of the ${moneyText(item.limit)} ${period}`;
    if (item.used >= item.limit) reached.push(`${stops} ${amount} is used.`);
    else if (item.used >= item.limit * 0.8) close.push(`${amount} is used.`);
  };
  spending(month, "monthly limit for all accounts", "No run can start.");
  if (day)
    spending(
      day,
      "daily limit for Lux credits",
      "No run can start with Lux credits.",
    );
  if (runs.used >= runs.limit)
    close.push(
      `${runs.used} of ${runs.limit} hosted runs are in progress, so new runs wait.`,
    );
  return { reached, close };
}

export async function readPlatformLimits(store: PostgresStore) {
  const role = await requireOperator(store, "read");
  const [use, changes] = await Promise.all([
    platformLimitUse(store),
    store.query(
      `SELECT actor,reason,previous_value,new_value,created_at
       FROM lux_allowance_audit WHERE owner=$1 ORDER BY id DESC LIMIT 20`,
      [PLATFORM_OWNER],
    ),
  ]);
  const { reached, close } = platformLimitWarnings(use);
  return {
    canChange: role !== "viewer",
    limits: use,
    warnings: [...reached, ...close],
    changes: changes.rows.map((row) => ({
      userId: personId(row.actor) ?? null,
      reason: row.reason as string,
      previous: row.previous_value as Partial<Record<PlatformLimit, number>>,
      next: row.new_value as Partial<Record<PlatformLimit, number>>,
      changedAt: (row.created_at as Date).toISOString(),
    })),
  };
}
export type PlatformLimitsView = Awaited<ReturnType<typeof readPlatformLimits>>;

async function changePlatformLimits(store: PostgresStore, raw: unknown) {
  await requireOperator(store, "edit");
  const { reason, ...change } = platformLimitChangeSchema.parse(raw);
  const platform = new PostgresStore(PLATFORM_OWNER, store.pool);
  const changed = await platform.transaction(async () => {
    // A run that is starting now finishes its check against the old limits.
    await lockHostedAdmission(platform);
    const before = await platformLimits(platform);
    const names = (Object.keys(change) as PlatformLimit[]).filter(
      (name) => change[name] !== undefined && change[name] !== before[name],
    );
    if (!names.length) return names;
    await platform.query(
      `INSERT INTO lux_platform_limits(owner,concurrent_runs,monthly_cents,daily_credit_cents)
       VALUES($1,$2,$3,$4) ON CONFLICT(owner) DO UPDATE SET
         concurrent_runs=COALESCE($2,lux_platform_limits.concurrent_runs),
         monthly_cents=COALESCE($3,lux_platform_limits.monthly_cents),
         daily_credit_cents=COALESCE($4,lux_platform_limits.daily_credit_cents)`,
      [
        PLATFORM_OWNER,
        change.concurrentRuns ?? null,
        change.monthlyCents ?? null,
        change.dailyCreditCents ?? null,
      ],
    );
    const pick = (values: Partial<Record<PlatformLimit, number>>) =>
      Object.fromEntries(names.map((name) => [name, values[name]]));
    await platform.query(
      `INSERT INTO lux_allowance_audit(owner,actor,reason,previous_value,new_value)
       VALUES($1,$2,$3,$4,$5)`,
      [PLATFORM_OWNER, store.owner, reason, pick(before), pick(change)],
    );
    return names;
  });
  if (changed.length)
    log.info("Platform limits changed", {
      actor: store.owner,
      limits: changed.join(","),
    });
}

// What the owner of the agent reads before approving its request.
export async function platformLimitFacts(
  store: PostgresStore,
  raw: unknown,
): Promise<ApprovalFact[]> {
  await requireOperator(store, "edit");
  const { reason, ...change } = platformLimitChangeSchema.parse(raw);
  const before = await platformLimits(store);
  return [
    { label: "Affects", value: "All accounts" },
    ...(Object.keys(platformLimitNames) as PlatformLimit[]).flatMap((name) => {
      const value = change[name];
      return value === undefined
        ? []
        : [
            {
              label: platformLimitNames[name],
              value: `${text(name, before[name])} now, ${text(name, value)} after`,
            },
          ];
    }),
    { label: "Reason", value: reason },
  ];
}

export async function operatorLimitsAPI(
  request: Request,
  store: PostgresStore,
  path: string,
  access?: CustomerAccess,
) {
  if (path !== "/api/operator/limits") return;
  ensure(
    request.method === "GET" || request.method === "PUT",
    "Method not allowed.",
    405,
  );
  await admitOperator(store, access);
  if (request.method === "PUT")
    await changePlatformLimits(store, await jsonBody(request));
  return Response.json(await readPlatformLimits(store), {
    headers: { "Cache-Control": "no-store" },
  });
}
