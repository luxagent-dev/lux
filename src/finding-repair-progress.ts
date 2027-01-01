import type { Finding, Run } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";

type Attempt = {
  id: string;
  state: Run["state"];
  publishing: boolean;
  waiting?: boolean;
  commit: string | null;
  // Lux still has the review of this fix.
  recorded: boolean;
  verification: Run["mergeVerification"] | null;
  pull: "open" | "closed" | "merged" | null;
  head: string | null;
};

export function repairProgress(
  attempt: Attempt | undefined,
  request: Finding["fixRequest"],
) {
  if (!attempt) return;
  if (attempt.commit) {
    if (
      attempt.verification ||
      attempt.pull === "merged" ||
      request?.mergedRevision === attempt.commit
    ) {
      if (!request || request.mergedRevision !== attempt.commit)
        return "merged";
      if (request.outcome === "passed") return;
      if (request.outcome === "still_broken") return "still_broken";
      if (request.checkUnavailable || request.outcome === "check_failed")
        return "unverified";
      return request.autoCheckedAt || request.deploymentId
        ? "verifying"
        : "deployment";
    }
    if (attempt.pull === "closed") return "closed";
    if (attempt.head && attempt.head !== attempt.commit) return "changed";
    return attempt.recorded ? "review" : undefined;
  }
  if (attempt.waiting && attempt.state === "completed") return "review";
  if (attempt.publishing) return "publishing";
  if (attempt.state === "queued") return "queued";
  if (attempt.state === "paused" || attempt.state === "pausing")
    return "paused";
  if (attempt.state === "stopping" || attempt.state === "stopped")
    return "stopped";
  if (attempt.state === "failed" || attempt.state === "blocked")
    return "failed";
  if (attempt.state === "completed") return "empty";
  return "drafting";
}

// Read only the newest attempt for each visible finding, using lux_runs_repair.
// Do not send the repair plan, provider errors or repository contents to the inbox.
export async function findingRepairs(
  store: PostgresStore,
  findings: Finding[],
) {
  if (!findings.length) return new Map<string, Attempt>();
  const { rows } = await store.query(
    `SELECT f.id,r.data->>'state' AS state,
       r.data->>'repairPublishing'='true' AND r.data#>'{repair,fork}' IS NULL AS publishing,
       r.data#>'{repair,fork}' IS NOT NULL AND EXISTS(SELECT FROM lux_repair_approvals a WHERE a.owner=$1 AND a.run_id=r.id AND a.used_at IS NULL AND a.expires_at>now()) AS waiting,
       r.data#>>'{repairResult,commit}' AS commit,
       r.data->>'mergeVerification' AS verification,
       s.run_id IS NOT NULL AS recorded,
       p.state AS pull,p.head_sha AS head
     FROM unnest($2::text[]) AS f(id)
     JOIN LATERAL (
       SELECT id,data FROM lux_records
       WHERE owner=$1 AND kind='run' AND data ? 'repair'
         AND data#>>'{repair,findingId}'=f.id
       ORDER BY sequence DESC LIMIT 1
     ) r ON true
     LEFT JOIN lux_outcome_publications s ON s.owner=$1 AND s.run_id=r.id
     LEFT JOIN lux_outcome_pulls p ON p.owner=$1 AND p.id=s.pull_id`,
    [store.owner, findings.map((f) => f.id)],
  );
  return new Map<string, Attempt>(rows.map((row) => [row.id, row]));
}
