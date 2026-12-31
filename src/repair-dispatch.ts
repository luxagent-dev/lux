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
  const active = await store.active();
  const page = (before?: string) =>
    store.query(
      `WITH candidates AS (
         SELECT sequence,data FROM lux_records WHERE owner=$1 AND kind='finding'
           AND data->>'status' IN ('confirmed','suspected')
           AND coalesce(data->>'duplicateOf','')='' AND coalesce(data->>'repairAutoAttemptedAt','')=''
           AND NOT data ? 'pullRequest' AND ($2::bigint IS NULL OR sequence<$2)
         ORDER BY sequence DESC LIMIT 20
       )
       SELECT f.sequence,f.data,p.data AS project,r.id AS run_id,
          r.data->>'state' AS state,r.data->>'agentId' AS agent_id,r.data->>'fixPreference' AS preference
       FROM candidates f
       LEFT JOIN lux_records p ON p.owner=$1 AND p.kind='project' AND p.id=(f.data->>'projectId')::uuid
       LEFT JOIN lux_records r ON r.owner=$1 AND r.kind='run' AND r.id=(f.data->>'runId')::uuid
       ORDER BY f.sequence DESC`,
      [store.owner, before],
    );
  let batch = await page();
  if (!batch.rows.length) return 0;
  // Read the repair history once, even when every finding on a page is ineligible.
  const history = await store.query(
    `SELECT data#>>'{repair,findingId}' AS finding_id,
       data#>>'{snapshot,project,id}' AS project_id,
       CASE WHEN (data->>'createdAt')::timestamptz>$2::timestamptz
         THEN coalesce((data#>>'{snapshot,agent,maxCostCents}')::integer,500) END AS cents
     FROM lux_records WHERE owner=$1 AND kind='run' AND data ? 'repair'`,
    [store.owner, new Date(Date.now() - 86400000).toISOString()],
  );
  const attempted = new Set<string>();
  const usage = new Map<string, { recent: number; reserved: number }>();
  for (const row of history.rows) {
    attempted.add(row.finding_id);
    if (row.cents === null) continue;
    const totals = usage.get(row.project_id) ?? { recent: 0, reserved: 0 };
    totals.recent++;
    totals.reserved += row.cents;
    usage.set(row.project_id, totals);
  }
  while (batch.rows.length) {
    for (const row of batch.rows) {
      const finding = row.data as Finding;
      const project = row.project as Project;
      const related = usage.get(finding.projectId);
      if (
        !project?.repairSettings?.enabled ||
        !project.repairEnabledAt ||
        finding.createdAt < project.repairEnabledAt ||
        attempted.has(finding.id) ||
        active.some((r) => r.snapshot.project.id === project.id)
      )
        continue;
      if (!["completed", "stopped"].includes(row.state)) continue;
      const source = {
        id: row.run_id,
        agentId: row.agent_id,
        fixPreference: row.preference,
      };
      if (
        !eligibleForDraft(
          project.repairSettings,
          finding,
          source,
          related?.recent ?? 0,
          related?.reserved ?? 0,
        )
      )
        continue;
      let queued = 0;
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
        if (error instanceof AutomationLookupError) return 0;
        await store.event(
          source.id,
          "Automatic fix could not start. Review repository access, run limits, and the finding before a manual attempt.",
        );
      }
      await store.update("finding", finding.id, {
        repairAutoAttemptedAt: new Date().toISOString(),
      });
      return queued;
    }
    if (batch.rows.length < 20) break;
    batch = await page(batch.rows.at(-1)!.sequence);
  }
  return 0;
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
