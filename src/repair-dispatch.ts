import { eligibleForDraft } from "./repair-rules.ts";
import { logFailure } from "./observability.ts";
import { reviewFeedback } from "./review-inputs.ts";
import type { PostgresStore } from "./postgres.ts";
import type { Finding, Project, Run } from "./domain.ts";
import { enqueue, activeRunCount } from "./hosted-runs.ts";
import { AutomationLookupError } from "./automation-grants.ts";
export async function enqueueAutomaticRepairs(store: PostgresStore) {
  // Serialize the eligibility scan and admission with policy changes and other starts.
  return store.transaction(() => scanDrafts(store));
}
async function scanDrafts(store: PostgresStore) {
  if ((await activeRunCount(store)) > 0) return 0;
  const findings = (
    await store.query(
      `SELECT data FROM lux_records WHERE owner=$1 AND kind='finding'
     AND data->>'status' IN ('confirmed','suspected')
     AND coalesce(data->>'duplicateOf','')='' AND coalesce(data->>'repairAutoAttemptedAt','')=''
     AND NOT data ? 'pullRequest'
     ORDER BY sequence DESC LIMIT 20`,
      [store.owner],
    )
  ).rows.map(({ data }) => data as Finding);
  if (!findings.length) return 0;
  // Finding the fix runs opens every saved run, so do it once for all findings.
  const history = await store.query(
    `WITH repairs AS MATERIALIZED (
      SELECT data#>>'{repair,findingId}' AS finding_id,
        data#>>'{snapshot,project,id}' AS project_id,data->>'createdAt' AS created_at,
        (data#>>'{snapshot,agent,maxCostCents}')::integer AS cents
      FROM lux_records WHERE owner=$1 AND kind='run' AND data ? 'repair')
     SELECT f.id,source.data AS source,
      EXISTS(SELECT 1 FROM repairs r WHERE r.finding_id=f.id) AS attempted,
      (SELECT count(*)::int FROM repairs r WHERE r.project_id=f.project_id
        AND r.created_at::timestamptz>$5::timestamptz) AS recent,
      (SELECT coalesce(sum(coalesce(r.cents,500)),0)::int FROM repairs r WHERE r.project_id=f.project_id
        AND r.created_at::timestamptz>$5::timestamptz) AS reserved
     FROM unnest($2::text[],$3::uuid[],$4::text[]) AS f(id,run_id,project_id)
     LEFT JOIN lux_records source ON source.owner=$1 AND source.kind='run' AND source.id=f.run_id`,
    [
      store.owner,
      findings.map((f) => f.id),
      findings.map((f) => f.runId),
      findings.map((f) => f.projectId),
      new Date(Date.now() - 86400000).toISOString(),
    ],
  );
  const byFinding = new Map(history.rows.map((row) => [row.id, row]));
  // Many bugs share a project. A deleted project has none to fix.
  const projects = new Map(
    (
      await store.query(
        "SELECT data FROM lux_records WHERE owner=$1 AND kind='project' AND id=ANY($2::uuid[])",
        [store.owner, [...new Set(findings.map((f) => f.projectId))]],
      )
    ).rows.map(({ data }) => [data.id, data as Project]),
  );
  const active = await store.active();
  let queued = 0;
  for (const finding of findings) {
    const related = byFinding.get(finding.id)!;
    const project = projects.get(finding.projectId);
    if (
      !project?.repairSettings?.enabled ||
      !project.repairEnabledAt ||
      finding.createdAt < project.repairEnabledAt ||
      related.attempted ||
      active.some((r) => r.snapshot.project.id === project.id)
    )
      continue;
    const source = related.source as Run | null;
    if (!source || !["completed", "stopped"].includes(source.state)) continue;
    if (
      !eligibleForDraft(
        project.repairSettings,
        finding,
        source,
        related.recent,
        related.reserved,
      )
    )
      continue;
    try {
      await store.savepoint(() =>
        enqueue(store, source.agentId, false, undefined, "api", undefined, {
          findingId: finding.id,
        }),
      );
      queued++;
    } catch (error) {
      logFailure("Automatic fix could not start", error, {
        owner: store.owner,
        runId: source.id,
      });
      if (error instanceof AutomationLookupError) break;
      await store.event(
        source.id,
        "Automatic fix could not start. Review repository access, run limits, and the finding before a manual attempt.",
      );
    }
    await store.update("finding", finding.id, {
      repairAutoAttemptedAt: new Date().toISOString(),
    });
    break;
  }
  return queued;
}

import { repairGithub } from "./repair-github.ts";
import { gh } from "./github-deployments.ts";
export async function enqueueRepairFeedback(
  store: PostgresStore,
  deadline = Date.now() + 5000,
) {
  if (Date.now() >= deadline) return;
  if ((await activeRunCount(store)) > 0) return;
  // Choose the latest attempt before filtering; an unfinished or failed retry
  // must prevent an older published attempt from receiving more feedback.
  const runs = (
    await store.query(
      `SELECT data FROM (
       SELECT DISTINCT ON (data#>>'{repair,findingId}') data,sequence
       FROM lux_records WHERE owner=$1 AND kind='run' AND data ? 'repair'
       ORDER BY data#>>'{repair,findingId}',sequence DESC
     ) latest WHERE data ? 'repairResult'
       AND (data#>>'{repair,revision}')::int<3
       AND data->>'state' IN ('completed','stopped')
       AND coalesce((data->>'repairFeedbackCheckedAt')::bigint,0)<=$2
       ORDER BY coalesce((data->>'repairFeedbackCheckedAt')::bigint,0),sequence LIMIT 1`,
      [store.owner, Date.now() - 5 * 60000],
    )
  ).rows.map((row) => row.data as Run);
  for (const run of runs) {
    if (Date.now() >= deadline) return;
    if (!run.repair || !run.repairResult) continue;
    // Claim the check before external reads, so failed or closed PRs rotate too.
    // The latest attempt becomes due again five minutes after this check.
    await store.update("run", run.id, { repairFeedbackCheckedAt: Date.now() });
    const project = await store.get("project", run.snapshot.project.id);
    if (
      !project.repairSettings?.enabled ||
      run.repair.revision >= (project.repairSettings.revisionLimit ?? 3)
    )
      continue;
    const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    const api = await repairGithub(store, project.repairSettings, signal);
    const prefix = `/repos/${run.repair.repository}`;
    const pr = gh.pull.parse(
      await api(prefix + `/pulls/${run.repairResult.number}`),
    );
    if (pr.state !== "open" || pr.head.sha !== run.repairResult.commit)
      continue;
    const comments = gh.comments.parse(
      await api(
        prefix +
          `/issues/${run.repairResult.number}/comments?per_page=100&page=${Math.max(1, Math.ceil((pr.comments || 0) / 100))}`,
      ),
    );
    const comment = comments
      .reverse()
      .find(
        (c): c is typeof c & { body: string; id: number } =>
          typeof c.body === "string" &&
          c.id !== undefined &&
          c.body.startsWith(
            `Changes requested for commit ${run.repairResult!.commit}:\n\n`,
          ) &&
          c.id !== run.repairFeedbackAttemptedId,
      );
    if (!comment) continue;
    const permission = gh.permission.parse(
      await api(
        prefix +
          `/collaborators/${encodeURIComponent(comment.user.login)}/permission`,
      ),
    );
    if (!["admin", "maintain", "write"].includes(permission.permission))
      continue;
    const feedback = reviewFeedback(comment.body, run.repairResult.commit);
    if (!feedback) continue;
    signal.throwIfAborted();
    try {
      await enqueue(store, run.agentId, false, undefined, "api", undefined, {
        findingId: run.repair.findingId,
        feedback,
        sha: run.repairResult.commit,
      });
    } catch (error) {
      logFailure("Requested changes could not start", error, {
        owner: store.owner,
        runId: run.id,
      });
      if (error instanceof AutomationLookupError) continue;
      await store.event(
        run.id,
        "Change request could not start. Review access, current PR state, and run limits before another attempt.",
      );
    }
    await store.update("run", run.id, {
      repairFeedbackAttemptedId: comment.id,
    });
    break;
  }
}
