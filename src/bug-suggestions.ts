import type { Finding } from "./domain.ts";

export type BugSuggestion = Finding &
  Required<Pick<Finding, "impact" | "suggestedFix">>;

// A report the Fixes feed can show: it says who is affected, what to change,
// and has evidence.
const REPORTED_FINDING_SQL = `data->>'status' IN ('confirmed','suspected')
  AND nullif(btrim(data->>'impact'),'') IS NOT NULL
  AND nullif(btrim(data->>'suggestedFix'),'') IS NOT NULL
  AND coalesce(jsonb_array_length(data->'evidenceIds'),0)>0`;
export const ACTIONABLE_FINDING_SQL = `${REPORTED_FINDING_SQL}
  AND data->>'resolution' IS DISTINCT FROM 'fixed'`;
// A bug, open or fixed: newBugFinding without its stored resolution, which
// can go stale. bugFindingSql applies the same rule in Postgres.
export function bugFinding(finding: Finding) {
  return (
    finding.status === "confirmed" ||
    (finding.status === "suspected" &&
      !!finding.impact?.trim() &&
      !!finding.suggestedFix?.trim() &&
      !!finding.evidenceIds?.length)
  );
}
export const bugFindingSql = (data = "data") =>
  `(${data}->>'status'='confirmed' OR (${REPORTED_FINDING_SQL.replaceAll("data->", `${data}->`)}))`;

// A new bug a run found: a confirmed finding, or a suspected report the Fixes
// feed shows. Runs without a verifier only produce suspected reports.
// newBugFindingSql applies the same rule to a finding's JSON column.
export function newBugFinding(finding: Finding) {
  return (
    finding.status === "confirmed" ||
    (finding.status === "suspected" &&
      !!finding.impact?.trim() &&
      !!finding.suggestedFix?.trim() &&
      !!finding.evidenceIds?.length &&
      finding.resolution !== "fixed")
  );
}
export const newBugFindingSql = (data = "data") =>
  `(${data}->>'status'='confirmed' OR (${ACTIONABLE_FINDING_SQL.replaceAll("data->", `${data}->`)}))`;

// A known bug a run hit again: its finding was matched to an earlier one.
// The bug still happens on the site, so the run counts as finding bugs.
export const repeatBugFinding = (finding: Pick<Finding, "status">) =>
  finding.status === "duplicate";
export const repeatBugFindingSql = (data = "data") =>
  `(${data}->>'status'='duplicate')`;

// What run notifications report: new bugs and regressions that came back.
export function reportableFinding(finding: Finding) {
  return (
    newBugFinding(finding) ||
    (finding.status === "duplicate" && !!finding.regressionOf)
  );
}
export const REPORTABLE_FINDING_SQL = `(${newBugFindingSql()} OR (data->>'status'='duplicate' AND data ? 'regressionOf'))`;
