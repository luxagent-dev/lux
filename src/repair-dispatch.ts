import { eligibleForDraft, withinDraftLimits } from "./repair-rules.ts";
import { logFailure } from "./observability.ts";
import { reviewFeedback } from "./review-inputs.ts";
import type { PostgresStore } from "./postgres.ts";
import type { Finding, Project, Run } from "./domain.ts";
import { enqueue, activeRunCount } from "./hosted-runs.ts";
import { AutomationLookupError } from "./automation-grants.ts";
export async function enqueueAutomaticRepairs(store: PostgresStore) {
  // Most checks find nothing to draft, so look before holding the workspace.
  if (!(await nextDraft(store))) return 0;
  // Choose again under the lock. That serializes eligibility and admission
  // with policy changes and other starts.
  return store.transaction(() => startDraft(store));
}
type Candidate = Pick<
  Finding,
  "id" | "projectId" | "runId" | "createdAt" | "severity" | "regressionOf"
>;
type Source = Pick<Run, "agentId" | "fixPreference">;
async function nextDraft(store: PostgresStore) {
  if ((await activeRunCount(store)) > 0) return;
  const active = await store.active();
  const projects = (
    await store.query(
      `SELECT data FROM lux_records WHERE owner=$1 AND kind='project'
         AND data#>>'{repairSettings,enabled}'='true' AND coalesce(data->>'repairEnabledAt','')<>''`,
      [store.owner],
    )
  ).rows
    .map(({ data }) => data as Project)
    .filter(
      (project) =>
        !project.repairSettings!.manualOnly &&
        !active.some((run) => run.snapshot.project.id === project.id),
    );
  if (!projects.length) return;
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
  const open = new Map(
    projects
      .filter((project) => {
        const used = usage.get(project.id);
        return withinDraftLimits(
          project.repairSettings!,
          used?.recent ?? 0,
          used?.reserved ?? 0,
        );
      })
      .map((project) => [project.id, project]),
  );
  if (!open.size) return;
  // Two flat reads, whatever the number of findings: a query per page would
  // hold the workspace for each round trip, and one join of findings to runs
  // is quadratic until Postgres has statistics for a new account.
  const allowed = (finding: Candidate, source: Source) => {
    const settings = open.get(finding.projectId)!.repairSettings!;
    const used = usage.get(finding.projectId);
    return eligibleForDraft(
      settings,
      finding,
      source,
      used?.recent ?? 0,
      used?.reserved ?? 0,
    );
  };
  const findings = (
    await store.query(
      `SELECT id::text AS id,data->>'projectId' AS "projectId",data->>'runId' AS "runId",
         data->>'createdAt' AS "createdAt",data->>'severity' AS severity,data->>'regressionOf' AS "regressionOf"
       FROM lux_records WHERE owner=$1 AND kind='finding' AND data->>'projectId'=ANY($2::text[])
         AND data->>'status' IN ('confirmed','suspected')
         AND coalesce(data->>'duplicateOf','')='' AND coalesce(data->>'repairAutoAttemptedAt','')=''
         AND NOT data ? 'pullRequest'
       ORDER BY sequence DESC`,
      [store.owner, [...open.keys()]],
    )
  ).rows.filter(
    (finding: Candidate) =>
      !attempted.has(finding.id) &&
      !(finding.createdAt < open.get(finding.projectId)!.repairEnabledAt!) &&
      // A run and its agent can only narrow the project's rule.
      allowed(finding, { agentId: "" }),
  ) as Candidate[];
  if (!findings.length) return;
  const runs = await store.query(
    `SELECT id::text AS id,data->>'agentId' AS "agentId",data->>'fixPreference' AS "fixPreference"
     FROM lux_records WHERE owner=$1 AND kind='run' AND id=ANY($2::uuid[])
       AND data->>'state' IN ('completed','stopped')`,
    [store.owner, [...new Set(findings.map((finding) => finding.runId))]],
  );
  const sources = new Map<string, Source>(
    runs.rows.map((run) => [run.id, run]),
  );
  for (const finding of findings) {
    const source = sources.get(finding.runId);
    if (source && allowed(finding, source))
      return { id: finding.id, runId: finding.runId, agentId: source.agentId };
  }
}
async function startDraft(store: PostgresStore) {
  const finding = await nextDraft(store);
  if (!finding) return 0;
  let queued = 0;
  try {
    await store.savepoint(() =>
      enqueue(store, finding.agentId, false, undefined, "api", undefined, {
        findingId: finding.id,
      }),
    );
    queued++;
  } catch (error) {
    logFailure("Automatic fix could not start", error, {
      owner: store.owner,
      runId: finding.runId,
    });
    if (error instanceof AutomationLookupError) return 0;
    await store.event(
      finding.runId,
      "Automatic fix could not start. Review repository access, run limits, and the finding before a manual attempt.",
    );
  }
  await store.update("finding", finding.id, {
    repairAutoAttemptedAt: new Date().toISOString(),
  });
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
     ) latest WHERE data ? 'repairResult' AND data#>'{repair,fork}' IS NULL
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
