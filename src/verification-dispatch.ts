import { getFindingWorkflow } from "./finding-queue.ts";
import type { PostgresStore } from "./postgres.ts";
import type { Finding } from "./domain.ts";
import { ACTIONABLE_FINDING_SQL } from "./bug-suggestions.ts";
import { enqueue, activeRunCount } from "./hosted-runs.ts";
import { verificationLimits } from "./verification-settings.ts";

// Unattempted -> queued only after source cleanup, opt-in, and budget admission.
// Queued -> terminal is the existing run lifecycle. No automatic retry or chain:
// each root gets one attempt; rejected admission leaves a manual check available.
// The account transaction serializes settings, counters, and run admission.
export async function enqueueAutomaticVerification(store: PostgresStore) {
  if ((await activeRunCount(store)) > 0) return 0;
  const { states } = await getFindingWorkflow(store);
  const closedKeys = states
    .filter((state) => state.category !== "open")
    .map((state) => state.key);
  const candidates = (
    await store.query(
      `SELECT f.data FROM lux_records f
     JOIN lux_records p ON p.owner=f.owner AND p.kind='project' AND p.id::text=f.data->>'projectId'
     JOIN lux_records source ON source.owner=f.owner AND source.kind='run' AND source.id::text=f.data->>'runId'
     JOIN lux_records agent ON agent.owner=f.owner AND agent.kind='agent' AND agent.id::text=source.data->>'agentId'
     WHERE NOT agent.data ? 'archivedAt' AND f.owner=$1 AND f.kind='finding'
     AND f.data->>'status' IN ('suspected','confirmed') AND (${ACTIONABLE_FINDING_SQL.replaceAll("data->", "f.data->")})
     AND coalesce(f.data->>'duplicateOf','')=''
     AND NOT f.data ? 'verificationAutoAttemptedAt'
     AND NOT (coalesce(f.data->>'queueState','triage')=ANY($2::text[]))
     AND p.data#>>'{verificationSettings,enabled}'='true'
     AND f.data->>'createdAt'>=p.data->>'verificationEnabledAt'
     AND source.data->>'state'='completed'
     AND NOT (source.data ? 'nativeCheck' OR source.data ? 'fixCheck' OR source.data ? 'repair' OR source.data ? 'pullRequest')
     AND coalesce((p.data#>>'{verificationSettings,totalBudgetCents}')::int,100)-coalesce((p.data->>'verificationReservedCents')::int,0)
       >= least(coalesce((source.data#>>'{snapshot,agent,maxCostCents}')::int,25),coalesce((p.data#>>'{verificationSettings,maxCostCents}')::int,25))
     AND NOT EXISTS (SELECT 1 FROM lux_records check_run WHERE check_run.owner=$1 AND check_run.kind='run'
       AND (check_run.data#>>'{nativeCheck,findingId}'=f.id::text OR check_run.data#>>'{fixCheck,findingId}'=f.id::text))
     ORDER BY f.sequence LIMIT 20`,
      [store.owner, closedKeys],
    )
  ).rows.map((row) => row.data as Finding);
  for (const candidate of candidates) {
    try {
      const queued = await store.transaction(async () => {
        const finding = await store.get("finding", candidate.id);
        const project = await store.get("project", finding.projectId);
        const settings = project.verificationSettings;
        if (
          !settings?.enabled ||
          !project.verificationEnabledAt ||
          finding.createdAt < project.verificationEnabledAt ||
          finding.verificationAutoAttemptedAt ||
          (await activeRunCount(store)) > 0
        )
          return false;
        const workflow = await getFindingWorkflow(store);
        if (
          workflow.states.some(
            (state) =>
              state.key === (finding.queueState || "triage") &&
              state.category !== "open",
          )
        )
          return false;
        const source = await store.get("run", finding.runId);
        if (
          source.state !== "completed" ||
          source.nativeCheck ||
          source.fixCheck ||
          source.repair
        )
          return false;
        if ((await store.get("agent", source.agentId)).archivedAt) return false;
        // A previous manual check, including an inconclusive attempt, prevents
        // unexpected automatic spending on the same finding.
        const previous = await store.query(
          `SELECT id FROM lux_records WHERE owner=$1 AND kind='run'
           AND (data#>>'{nativeCheck,findingId}'=$2 OR data#>>'{fixCheck,findingId}'=$2) LIMIT 1`,
          [store.owner, finding.id],
        );
        if (previous.rowCount) return false;
        const reserved = project.verificationReservedCents || 0;
        const limit = verificationLimits(
          source.snapshot.agent,
          project,
        ).maxCostCents;
        if (reserved + limit > settings.totalBudgetCents) return false;
        await enqueue(store, source.agentId, false, finding.id, "api");
        await store.update("project", project.id, {
          verificationReservedCents: reserved + limit,
        });
        await store.update("finding", finding.id, {
          verificationAutoAttemptedAt: new Date().toISOString(),
        });
        return true;
      });
      if (queued) return 1;
    } catch {
      // enqueue only reserves/records work; rollback removes partial admission.
      // Persist the failed attempt separately so a cron cannot retry indefinitely.
      await store.transaction(async () => {
        const current = await store.get("finding", candidate.id);
        if (current.verificationAutoAttemptedAt) return;
        await store.update("finding", candidate.id, {
          verificationAutoAttemptedAt: new Date().toISOString(),
        });
        await store.event(
          candidate.runId,
          "Automatic verification could not start. Review access and limits before a manual check.",
        );
      });
    }
  }
  return 0;
}
