import { reviewFeedback } from "./review-inputs.ts";
import type { PostgresStore } from "./postgres.ts";
import type { Finding } from "./domain.ts";
import { enqueue, activeRunCount } from "./hosted-runs.ts";
export async function enqueueAutomaticRepairs(store: PostgresStore) {
  if ((await activeRunCount(store)) > 0) return 0;
  const findings = (
    await store.query(
      `SELECT data FROM lux_records WHERE owner=$1 AND kind='finding'
     AND data->>'status' IN ('confirmed','suspected')
     AND coalesce(data->>'duplicateOf','')='' AND coalesce(data->>'repairAutoAttemptedAt','')=''
     ORDER BY sequence DESC LIMIT 20`,
      [store.owner],
    )
  ).rows.map(({ data }) => data as Finding);
  if (!findings.length) return 0;
  const runs = await store.list("run");
  const active = await store.active();
  let queued = 0;
  for (const finding of findings) {
    const project = await store.get("project", finding.projectId);
    const settings = project.repairSettings;
    if (
      !settings?.enabled ||
      !project.repairEnabledAt ||
      finding.createdAt < project.repairEnabledAt ||
      runs.some((r) => r.repair?.findingId === finding.id) ||
      active.some((r) => r.snapshot.project.id === project.id)
    )
      continue;
    const source = runs.find((r) => r.id === finding.runId);
    if (!source || !["completed", "stopped"].includes(source.state)) continue;
    const recent = runs.filter(
      (r) =>
        r.repair &&
        r.snapshot.project.id === project.id &&
        Date.parse(r.createdAt) > Date.now() - 86400000,
    );
    if (recent.length >= 3) continue;
    await store.update("finding", finding.id, {
      repairAutoAttemptedAt: new Date().toISOString(),
    });
    try {
      await enqueue(store, source.agentId, false, undefined, "api", undefined, {
        findingId: finding.id,
      });
      queued++;
    } catch {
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
export async function enqueueRepairFeedback(store: PostgresStore) {
  if ((await activeRunCount(store)) > 0) return;
  const runs = await store.list("run");
  const seen = new Set<string>();
  for (const run of runs) {
    if (!run.repair || seen.has(run.repair.findingId)) continue;
    seen.add(run.repair.findingId);
    if (
      !run.repairResult ||
      run.repair.revision >= 3 ||
      !["completed", "stopped"].includes(run.state)
    )
      continue;
    const project = await store.get("project", run.snapshot.project.id);
    if (!project.repairSettings?.enabled) continue;
    const api = await repairGithub(store, project.repairSettings);
    const prefix = `/repos/${run.repair.repository}`;
    const pr = await api(prefix + `/pulls/${run.repairResult.number}`);
    if (pr.state !== "open" || pr.head.sha !== run.repairResult.commit)
      continue;
    const comments = await api(
      prefix +
        `/issues/${run.repairResult.number}/comments?per_page=100&page=${Math.max(1, Math.ceil((pr.comments || 0) / 100))}`,
    );
    const comment = comments
      .reverse()
      .find(
        (c: any) =>
          typeof c.body === "string" &&
          c.body.startsWith(
            `Changes requested for commit ${run.repairResult!.commit}:\n\n`,
          ) &&
          c.id !== run.repairFeedbackAttemptedId,
      );
    if (!comment) continue;
    const permission = await api(
      prefix +
        `/collaborators/${encodeURIComponent(comment.user.login)}/permission`,
    );
    if (!["admin", "maintain", "write"].includes(permission.permission))
      continue;
    const feedback = reviewFeedback(comment.body, run.repairResult.commit);
    if (!feedback) continue;
    await store.update("run", run.id, {
      repairFeedbackAttemptedId: comment.id,
    });
    try {
      await enqueue(store, run.agentId, false, undefined, "api", undefined, {
        findingId: run.repair.findingId,
        feedback,
        sha: run.repairResult.commit,
      });
    } catch {
      await store.event(
        run.id,
        "Change request could not start. Review access, current PR state, and run limits before another attempt.",
      );
    }
    break;
  }
}
