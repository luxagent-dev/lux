import type * as z from "zod";
import { operatorAccountsQuery } from "./operational-log-inputs.ts";
import { admitOperatorRead } from "./operator-runs.ts";
import { admitOperator, knownEmails } from "./operator-admins.ts";
import { personId } from "./identity.ts";
import { RUN_PROBLEM_SQL } from "./run-problems.ts";
import { PostgresStore } from "./postgres.ts";
import { ACCOUNT_LIMITS_SQL, accountLimits } from "./account-allowances.ts";
import { monthlyCommittedCents } from "./platform-limits.ts";

export type OperatorAccount = {
  owner: string;
  step: string;
  lastActiveAt: Date | null;
  connectedAgents: number;
  providers: string[];
  projects: number;
  runs: number;
  completedRuns: number;
  problemRuns: number;
  lastRun: {
    id: string;
    state: string;
    reason: string | null;
    createdAt: string;
  } | null;
  // This month's spending with what running runs hold, the limits in effect,
  // and the most that the customer may set themselves.
  limits: {
    usedCents: number;
    monthlyCents: number;
    concurrentRuns: number;
    allowedMonthlyCents: number;
    allowedConcurrentRuns: number;
  };
  // Null for a person's own account.
  company: {
    signIn: "none" | "connected" | "required";
    stripeCustomerId: string | null;
  } | null;
};

// Every company, every account that has done anything in Lux, and the first setup step it has
// not finished. Someone who only signed up has no record here; the sign-in
// service lists them. Counts and states only, never names, targets or keys.
//
// | First fact that is missing        | step                  |
// | a saved provider key              | needs_provider_key    |
// | a provider key that was accepted  | provider_key_rejected |
// | a project                         | needs_project         |
// | a run                             | needs_run             |
// | a completed run                   | no_completed_run      |
// | none                              | active                |
export async function listOperatorAccounts(
  store: PostgresStore,
  raw: unknown,
  access?: { owner: string; scopes: string[] },
) {
  const input = operatorAccountsQuery.parse(raw);
  await admitOperatorRead(store, access);
  return findAccounts(store, input);
}

async function findAccounts(
  store: PostgresStore,
  input: z.infer<typeof operatorAccountsQuery>,
) {
  const { rows } = await store.query(
    `WITH provider_keys AS (
      SELECT owner,'openai' AS provider,validated,updated_at FROM lux_openai_keys WHERE value IS NOT NULL
      UNION ALL SELECT owner,provider,validated,updated_at FROM lux_provider_keys WHERE value IS NOT NULL
      UNION ALL SELECT owner,provider,validated,updated_at FROM lux_saved_provider_keys WHERE value IS NOT NULL
    ), saved AS (
      SELECT owner,array_agg(DISTINCT provider ORDER BY provider) AS providers,
        bool_or(validated) AS accepted,max(updated_at) AS at FROM provider_keys GROUP BY owner
    ), connected AS (
      SELECT owner,count(*) FILTER(WHERE revoked_at IS NULL AND expires_at>now())::int AS agents,
        max(COALESCE(last_used_at,created_at)) AS at FROM (
          SELECT owner,revoked_at,expires_at,last_used_at,created_at FROM lux_agent_connections WHERE code_used
          UNION ALL SELECT owner,revoked_at,expires_at,last_used_at,created_at FROM lux_customer_tokens
        ) credentials GROUP BY owner
    ), used AS (
      SELECT owner,count(*) FILTER(WHERE kind='project')::int AS projects,
        count(*) FILTER(WHERE kind='run')::int AS runs,
        count(*) FILTER(WHERE kind='run' AND data->>'state'='completed')::int AS completed,
        count(*) FILTER(WHERE kind='run' AND ${RUN_PROBLEM_SQL})::int AS problems,
        max((data->>'createdAt')::timestamptz) AS at,
        max(sequence) FILTER(WHERE kind='run') AS last_run
      FROM lux_records WHERE kind IN ('project','run') GROUP BY owner
    ), accounts AS (
      SELECT owner,COALESCE(c.agents,0) AS agents,COALESCE(s.providers,'{}') AS providers,
        COALESCE(u.projects,0) AS projects,COALESCE(u.runs,0) AS runs,
        COALESCE(u.completed,0) AS completed,COALESCE(u.problems,0) AS problems,u.last_run,
        GREATEST(c.at,s.at,u.at) AS last_active,
        CASE WHEN s.owner IS NULL THEN 'needs_provider_key'
          WHEN NOT s.accepted THEN 'provider_key_rejected'
          WHEN COALESCE(u.projects,0)=0 THEN 'needs_project'
          WHEN COALESCE(u.runs,0)=0 THEN 'needs_run'
          WHEN u.completed=0 THEN 'no_completed_run'
          ELSE 'active' END AS step
      FROM connected c FULL JOIN saved s USING(owner) FULL JOIN used u USING(owner)
        FULL JOIN (SELECT owner,deleted_at FROM lux_workspaces) w USING(owner)
      WHERE owner NOT IN (SELECT k.owner FROM lux_openai_keys k WHERE k.deleted_at IS NOT NULL)
        AND w.deleted_at IS NULL
    )
    SELECT a.owner,a.step,a.last_active AS "lastActiveAt",a.agents AS "connectedAgents",
      a.providers,a.projects,a.runs,a.completed AS "completedRuns",a.problems AS "problemRuns",
      CASE WHEN r.id IS NULL THEN NULL ELSE jsonb_build_object('id',r.id,'state',r.data->>'state',
        'reason',r.data->>'stopReason','createdAt',r.data->>'createdAt') END AS "lastRun",
      jsonb_build_object('usedCents',COALESCE(m.cents,0),
        'monthlyCents',limits.monthly_cents,'concurrentRuns',limits.concurrent_runs,
        'allowedMonthlyCents',limits.allowed_monthly_cents,
        'allowedConcurrentRuns',limits.allowed_concurrent_runs) AS limits,
      CASE WHEN w.owner IS NULL THEN NULL ELSE jsonb_build_object(
        'signIn',CASE WHEN i.owner IS NULL THEN 'none' WHEN i.required_since IS NULL THEN 'connected' ELSE 'required' END,
        'stripeCustomerId',b.stripe_customer_id) END AS company
    FROM accounts a LEFT JOIN lux_records r ON r.sequence=a.last_run
      LEFT JOIN lux_usage m ON m.owner=a.owner AND m.month=date_trunc('month',now() AT TIME ZONE 'UTC')::date
      LEFT JOIN LATERAL (SELECT ${ACCOUNT_LIMITS_SQL}
        FROM (VALUES(a.owner)) AS account(owner)
        LEFT JOIN lux_limits l USING(owner) LEFT JOIN lux_allowances a USING(owner)) limits ON true
      LEFT JOIN lux_workspaces w ON w.owner=a.owner
      LEFT JOIN lux_workspace_sso i ON i.owner=a.owner
      LEFT JOIN lux_workspace_billing b ON b.owner=a.owner
    WHERE $1::text IS NULL OR a.step=$1
    ORDER BY a.last_active DESC NULLS LAST,a.owner LIMIT $2`,
    [input.step ?? null, input.limit + 1],
  );
  return {
    accounts: rows.slice(0, input.limit) as OperatorAccount[],
    // More accounts match than were returned. Raise limit or filter by step.
    limitReached: rows.length > input.limit,
  };
}

// The same accounts with a name for each, for the people who use /admin. Agents
// don't get customers' names or addresses, so this is not part of the API.
export async function readAccountDirectory(store: PostgresStore) {
  await admitOperator(store);
  const { accounts, limitReached } = await findAccounts(store, { limit: 500 });
  const [companies, emails] = await Promise.all([
    store.query("SELECT owner,name FROM lux_workspaces WHERE owner=ANY($1)", [
      accounts.map(({ owner }) => owner),
    ]),
    knownEmails(accounts.flatMap(({ owner }) => personId(owner) || [])),
  ]);
  const names = new Map<string, string>(
    companies.rows.map((row) => [row.owner, row.name]),
  );
  return {
    limitReached,
    accounts: accounts.map(({ owner, limits, company, lastActiveAt }) => {
      const userId = personId(owner);
      return {
        owner,
        userId: userId ?? null,
        name: names.get(owner) || (userId && emails.get(userId)) || owner,
        limits,
        company,
        lastActiveAt: lastActiveAt?.toISOString() ?? null,
      };
    }),
  };
}
export type AccountDirectory = Awaited<ReturnType<typeof readAccountDirectory>>;

// One account as an operator reads it in the browser. Like the directory, it
// has a person's address, so agents must not get it.
export async function readNamedAccount(store: PostgresStore, owner: string) {
  await admitOperator(store);
  const target = new PostgresStore(owner, store.pool);
  const userId = personId(owner);
  const [limits, usedCents, emails] = await Promise.all([
    accountLimits(target),
    monthlyCommittedCents(target, owner),
    knownEmails(userId ? [userId] : []),
  ]);
  return {
    email: userId && emails.get(userId),
    usedCents,
    monthlyCents: limits.monthly_cents,
    allowedMonthlyCents: limits.allowed_monthly_cents,
    concurrentRuns: limits.concurrent_runs,
    allowedConcurrentRuns: limits.allowed_concurrent_runs,
  };
}
