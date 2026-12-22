import { operatorAccountsQuery } from "./operational-log-inputs.ts";
import { admitOperatorRead } from "./operator-runs.ts";
import { RUN_PROBLEM_SQL } from "./run-problems.ts";
import type { PostgresStore } from "./postgres.ts";

// Every account that has done anything in Lux, and the first setup step it has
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
      WHERE owner NOT IN (SELECT k.owner FROM lux_openai_keys k WHERE k.deleted_at IS NOT NULL)
    )
    SELECT a.owner,a.step,a.last_active AS "lastActiveAt",a.agents AS "connectedAgents",
      a.providers,a.projects,a.runs,a.completed AS "completedRuns",a.problems AS "problemRuns",
      CASE WHEN r.id IS NULL THEN NULL ELSE jsonb_build_object('id',r.id,'state',r.data->>'state',
        'reason',r.data->>'stopReason','createdAt',r.data->>'createdAt') END AS "lastRun"
    FROM accounts a LEFT JOIN lux_records r ON r.sequence=a.last_run
    WHERE $1::text IS NULL OR a.step=$1
    ORDER BY a.last_active DESC NULLS LAST,a.owner LIMIT $2`,
    [input.step ?? null, input.limit + 1],
  );
  return {
    accounts: rows.slice(0, input.limit),
    // More accounts match than were returned. Raise limit or filter by step.
    limitReached: rows.length > input.limit,
  };
}
