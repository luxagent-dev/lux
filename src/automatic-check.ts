import { newBugFinding } from "./bug-suggestions.ts";
import type { Finding, Project, Run } from "./domain.ts";
import { getFindingWorkflow } from "./finding-queue.ts";
import type { PostgresStore } from "./postgres.ts";
import { verificationLimits } from "./verification-settings.ts";

// The project checks findings on its own, and did when this one was reported.
const checksFinding = (
  project: Pick<Project, "verificationSettings" | "verificationEnabledAt">,
  finding: Pick<Finding, "createdAt">,
) =>
  !!project.verificationSettings?.enabled &&
  !!project.verificationEnabledAt &&
  finding.createdAt >= project.verificationEnabledAt;

// Whether an automatic check may still be admitted for this finding, and the
// cents it would reserve.
export async function automaticCheckCents(
  store: PostgresStore,
  finding: Finding,
  project: Project,
  source: Run,
) {
  if (
    !checksFinding(project, finding) ||
    finding.verificationAutoAttemptedAt ||
    finding.duplicateOf ||
    !newBugFinding(finding) ||
    source.state !== "completed" ||
    source.nativeCheck ||
    source.fixCheck ||
    source.repair ||
    source.pullRequest
  )
    return undefined;
  const { states } = await getFindingWorkflow(store);
  if (
    states.some(
      (state) =>
        state.key === (finding.queueState || "triage") &&
        state.category !== "open",
    )
  )
    return undefined;
  if ((await store.get("agent", source.agentId)).archivedAt) return undefined;
  // A previous manual check, including an inconclusive attempt, prevents
  // unexpected automatic spending on the same finding.
  const checks = await store.query(
    `SELECT 1 FROM lux_records WHERE owner=$1 AND kind='run'
     AND (data#>>'{nativeCheck,findingId}'=$2 OR data#>>'{fixCheck,findingId}'=$2) LIMIT 1`,
    [store.owner, finding.id],
  );
  if (checks.rowCount) return undefined;
  const cents = verificationLimits(source.snapshot.agent, project).maxCostCents;
  return (project.verificationReservedCents || 0) + cents >
    project.verificationSettings!.totalBudgetCents
    ? undefined
    : cents;
}
