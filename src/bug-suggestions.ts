import type { Finding } from "./domain.ts";

export type BugSuggestion = Finding &
  Required<Pick<Finding, "impact" | "suggestedFix">>;

export const ACTIONABLE_FINDING_SQL = `data->>'status' IN ('confirmed','suspected')
  AND nullif(btrim(data->>'impact'),'') IS NOT NULL
  AND nullif(btrim(data->>'suggestedFix'),'') IS NOT NULL
  AND coalesce(jsonb_array_length(data->'evidenceIds'),0)>0
  AND data->>'resolution' IS DISTINCT FROM 'fixed'`;

export function reportableFinding(finding: Finding) {
  return (
    finding.status === "confirmed" ||
    (finding.status === "suspected" &&
      !!finding.impact?.trim() &&
      !!finding.suggestedFix?.trim() &&
      !!finding.evidenceIds?.length &&
      finding.resolution !== "fixed") ||
    (finding.status === "duplicate" && !!finding.regressionOf)
  );
}
