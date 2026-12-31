import type { Run } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
// Financial facts survive content erasure. Never retain the assignment, target
// origin, credentials, findings, session IDs, or evidence in this projection.
export function financialFacts(run: Run) {
  return {
    id: run.id,
    createdAt: run.createdAt,
    source: run.source,
    model: run.model,
    execution: run.execution,
    billing: run.billing,
    vanillaStartedAt: run.vanillaStartedAt,
    completedAt: run.completedAt,
    hasNativeSession: !!(
      run.sessionId ||
      run.explorerSessionId ||
      run.verifierSessionIds?.length
    ),
    ...(run.fixCheck ? { fixCheck: {} } : {}),
    snapshot: {
      agent: { mode: run.snapshot?.agent?.mode },
      project: {
        id: run.snapshot?.project?.id || "unattributed",
        name: run.snapshot?.project?.name || "Deleted project",
      },
    },
  };
}
export async function recordRunAttribution(
  store: Pick<PostgresStore, "query" | "owner">,
  run: Run,
  creationSha?: string,
) {
  await store.query(
    "INSERT INTO lux_run_attribution(owner,run_id,project_id,project_name,facts,control_sha) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(owner,run_id) DO UPDATE SET facts=EXCLUDED.facts || jsonb_build_object('hasNativeSession',COALESCE((lux_run_attribution.facts->>'hasNativeSession')::boolean,false) OR (EXCLUDED.facts->>'hasNativeSession')::boolean) WHERE lux_run_attribution.facts IS DISTINCT FROM (EXCLUDED.facts || jsonb_build_object('hasNativeSession',COALESCE((lux_run_attribution.facts->>'hasNativeSession')::boolean,false) OR (EXCLUDED.facts->>'hasNativeSession')::boolean))",
    [
      store.owner,
      run.id,
      run.snapshot?.project?.id || "unattributed",
      run.snapshot?.project?.name || "Deleted project",
      JSON.stringify(financialFacts(run)),
      creationSha && /^[a-f0-9]{40}$/.test(creationSha) ? creationSha : null,
    ],
  );
}
// The cost facts of every run of the account in $1, live or erased. Totals add
// up thousands of runs, so they read these small rows and not each saved run
// with its task and report. OFFSET 0 keeps a caller's filters from unpacking
// every saved run to find the few that have no facts.
// Only an erased run's own session facts count; a live run still has its
// sessions.
export const billingRunRows = `(SELECT run_id AS id,facts AS data FROM lux_run_attribution WHERE owner=$1
  UNION ALL
  (SELECT id,jsonb_build_object('createdAt',data->'createdAt','completedAt',data->'completedAt',
      'vanillaStartedAt',data->'vanillaStartedAt','source',data->'source','model',data->'model',
      'billing',data->'billing','fixCheck',data->'fixCheck','snapshot',jsonb_build_object(
        'agent',jsonb_build_object('mode',data#>'{snapshot,agent,mode}'),
        'project',jsonb_build_object('id',data#>'{snapshot,project,id}','name',data#>'{snapshot,project,name}')))
    FROM lux_records saved WHERE owner=$1 AND kind='run'
    AND NOT EXISTS(SELECT 1 FROM lux_run_attribution a WHERE a.owner=$1 AND a.run_id=saved.id) OFFSET 0))`;
export const financialRunFields = new Set([
  "source",
  "model",
  "execution",
  "billing",
  "vanillaStartedAt",
  "completedAt",
  "sessionId",
  "explorerSessionId",
  "verifierSessionIds",
]);

export async function prepareFinancialErasure(store: PostgresStore, run: Run) {
  await recordRunAttribution(store, run);
  await store.query(
    "UPDATE lux_run_attribution a SET control_sha=NULL,facts=jsonb_set(facts,'{hasNativeSession}',to_jsonb(COALESCE((facts->>'hasNativeSession')::boolean,false) OR EXISTS(SELECT 1 FROM lux_sessions s WHERE s.owner=$1 AND s.run_id=$2))) || jsonb_build_object('missingUsageSessions',(SELECT count(*)::int FROM lux_sessions s WHERE s.owner=$1 AND s.run_id=$2 AND NOT EXISTS(SELECT 1 FROM lux_model_usage u WHERE u.owner=s.owner AND u.run_id=s.run_id AND u.session_id=s.session_id))) WHERE a.owner=$1 AND a.run_id=$2",
    [store.owner, run.id],
  );
}
