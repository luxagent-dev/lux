import { logFailure } from "./observability.ts";
import { reviewFeedback } from "./review-inputs.ts";
import type { PostgresStore } from "./postgres.ts";
import type { Finding, Run } from "./domain.ts";
import { enqueue, activeRunCount } from "./hosted-runs.ts";
import { projectRepository } from "./repository-address.ts";
import { savedTestOf } from "./repository-tests.ts";
export async function enqueueAutomaticRepairs(store: PostgresStore) {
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
  const history = await store.query(
    `SELECT f.id,source.data AS source,
      EXISTS(SELECT 1 FROM lux_records r WHERE r.owner=$1 AND r.kind='run'
        AND r.data#>>'{repair,findingId}'=f.id) AS attempted,
      (SELECT count(*)::int FROM lux_records r WHERE r.owner=$1 AND r.kind='run'
        AND r.data ? 'repair' AND r.data#>>'{snapshot,project,id}'=f.project_id
        AND (r.data->>'createdAt')::timestamptz>$5::timestamptz) AS recent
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
  const active = await store.active();
  let queued = 0;
  for (const finding of findings) {
    const related = byFinding.get(finding.id)!;
    const project = await store.get("project", finding.projectId);
    const settings = project.repairSettings;
    if (
      !settings?.enabled ||
      !project.repairEnabledAt ||
      finding.createdAt < project.repairEnabledAt ||
      related.attempted ||
      // A repository's bug waits for a test that shows it.
      (projectRepository(project) && !savedTestOf(finding.reproduction)) ||
      active.some((r) => r.snapshot.project.id === project.id)
    )
      continue;
    const source = related.source as Run | null;
    if (!source || !["completed", "stopped"].includes(source.state)) continue;
    if (related.recent >= 3) continue;
    await store.update("finding", finding.id, {
      repairAutoAttemptedAt: new Date().toISOString(),
    });
    try {
      await enqueue(store, source.agentId, false, undefined, "api", undefined, {
        findingId: finding.id,
      });
      queued++;
    } catch (error) {
      logFailure("Automatic fix could not start", error, {
        owner: store.owner,
        runId: source.id,
      });
      await store.event(
        source.id,
        "Automatic fix could not start. Review repository access, run limits, and the finding before a manual attempt.",
      );
    }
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
    if (!project.repairSettings?.enabled) continue;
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
    await store.update("run", run.id, {
      repairFeedbackAttemptedId: comment.id,
    });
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
      await store.event(
        run.id,
        "Change request could not start. Review access, current PR state, and run limits before another attempt.",
      );
    }
    break;
  }
}
