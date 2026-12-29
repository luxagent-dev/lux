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
// Live rows preserve legacy imports and exact current facts. Erased rows use
// only their explicit financial projection. Callers must still filter owner.
export const billingRunRows = `(SELECT owner,id,kind,data FROM lux_records WHERE kind='run' UNION ALL SELECT a.owner,a.run_id AS id,'run' AS kind,a.facts AS data FROM lux_run_attribution a WHERE NOT EXISTS(SELECT 1 FROM lux_records r WHERE r.owner=a.owner AND r.kind='run' AND r.id=a.run_id))`;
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
