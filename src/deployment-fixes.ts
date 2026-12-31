import { defaultWorkflow } from "./finding-workflow.ts";

// A deployment pays for at most this many checks, including later dispatches.
export const DEPLOY_FIX_CHECK_LIMIT = 5;

// A timed status must beat all other clocks (breaking ties by ID) and all
// untimed IDs. An untimed status must beat every ID. A cycle has no winner.
export const latestStatus = `CASE
  WHEN r.latest_untimed_id=r.highest_status_id THEN r.latest_untimed_id
  WHEN r.latest_timed_id>coalesce(r.latest_untimed_id,0) THEN r.latest_timed_id
END`;

// Dispatch must sleep when the same query used to start checks has no work.
// The correlated form looks across rules. The other selects one bounded batch.
export function deployCandidates(dispatch: boolean) {
  const owner = dispatch ? "r.owner" : "$1";
  const project = dispatch ? "e.production_project_id::text" : "$2";
  const repository = dispatch ? "lower(r.repository_name)" : "$4";
  const repositoryId = dispatch ? "r.repository_id::text" : "$5::text";
  const rule = dispatch ? "r.id" : "$6::uuid";
  const deployment = dispatch ? "e.deployment_id" : "$7::bigint";
  const mergedOnly = dispatch ? "true" : "$8::boolean";
  return `
    FROM lux_records f
    ${dispatch ? "" : "LEFT JOIN lux_deployment_events e ON e.rule_id=$6 AND e.deployment_id=$7"}
    LEFT JOIN lux_finding_workflows w ON w.owner=f.owner
    LEFT JOIN lux_deployment_fix_attempts t ON t.rule_id=${rule} AND t.deployment_id=${deployment}
      AND t.finding_id=f.id AND t.requested_at=f.data#>>'{fixRequest,requestedAt}'
    WHERE f.owner=${owner} AND f.kind='finding' AND f.data ? 'fixRequest'
      AND f.data->>'projectId'=${project}
      AND NOT (f.data->'fixRequest' ?| ARRAY['settledAt','autoCheckedAt','checkUnavailable'])
      AND NOT f.data ? 'pullRequest' AND f.data->>'status' IN ('confirmed','suspected')
      AND coalesce(f.data->>'duplicateOf','')=''
      AND (SELECT state->>'category' FROM jsonb_array_elements(
        coalesce(w.states,'${JSON.stringify(defaultWorkflow)}'::jsonb)) WITH ORDINALITY AS states(state,position)
        ORDER BY (state->>'key'=coalesce(f.data->>'queueState','triage')) DESC,position LIMIT 1)='open'
      AND NOT EXISTS (SELECT 1 FROM lux_records c WHERE c.owner=f.owner AND c.kind='run'
        AND coalesce(c.data#>>'{nativeCheck,findingId}',c.data#>>'{fixCheck,findingId}')=f.id::text
        AND c.data->>'createdAt'>=f.data#>>'{fixRequest,requestedAt}')
      AND CASE WHEN NOT (f.data->'fixRequest' ? 'mergedRevision') THEN NOT ${mergedOnly}
        ELSE f.data#>>'{fixRequest,mergeCommit}' ~ '^[a-f0-9]{40}$'
          AND (${rule} IS NULL
            ${dispatch ? "OR (e.production_sha IS NULL AND e.fix_retry_at IS NOT NULL)" : ""}
            OR (e.production_sha IS NOT NULL
            AND date_trunc('second',coalesce(f.data#>>'{fixRequest,mergedAt}',
              f.data#>>'{fixRequest,requestedAt}')::timestamptz)<=e.production_created_at))
          AND CASE WHEN f.data#>>'{fixRequest,mergedRepositoryId}' IS NOT NULL AND ${repositoryId} IS NOT NULL
            THEN f.data#>>'{fixRequest,mergedRepositoryId}'=${repositoryId}
            ELSE f.data#>>'{fixRequest,mergedRepository}'=${repository} END END
      AND (t.finding_id IS NULL OR t.retry_at IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM lux_records b WHERE b.owner=f.owner AND b.kind='run' AND b.id=t.blocked_by
        AND b.data->>'state' NOT IN ('completed','stopped','failed')
        AND NOT (b.data->>'state'='blocked' AND b.data->>'completedAt' IS NOT NULL))`;
}
