import { newBugFinding } from "./bug-suggestions.ts";
import type { Finding, Project, Run } from "./domain.ts";
import { getFindingWorkflow } from "./finding-queue.ts";
import type { PostgresStore } from "./postgres.ts";
import { runFinished } from "./run-transitions.ts";
import { verificationLimits } from "./verification-settings.ts";

const ALERT_WAIT_MS = 3 * 60 * 60_000;

// The project checks findings on its own, and did when this one was reported.
export const checksFinding = (
  project: Pick<Project, "verificationSettings" | "verificationEnabledAt">,
  finding: Pick<Finding, "createdAt">,
) =>
  !!project.verificationSettings?.enabled &&
  !!project.verificationEnabledAt &&
  finding.createdAt >= project.verificationEnabledAt;

async function findingChecks(store: PostgresStore, findingId: string) {
  return (
    await store.query(
      `SELECT data FROM lux_records WHERE owner=$1 AND kind='run'
       AND (data#>>'{nativeCheck,findingId}'=$2 OR data#>>'{fixCheck,findingId}'=$2)`,
      [store.owner, findingId],
    )
  ).rows.map((row) => row.data as Run);
}

// Whether an automatic check may still be admitted for this finding, and the
// cents it would reserve. Admission and held alerts share this rule, so an
// alert never waits for a check that admission would refuse.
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
  if ((await findingChecks(store, finding.id)).length) return undefined;
  const cents = verificationLimits(source.snapshot.agent, project).maxCostCents;
  return (project.verificationReservedCents || 0) + cents >
    project.verificationSettings!.totalBudgetCents
    ? undefined
    : cents;
}

// What a queued alert for a suspected finding does next:
//   second check possible, queued or running -> wait
//   reproduced the bug                       -> confirmed
//   did not reproduce the bug                -> drop
//   impossible, inconclusive, or three hours -> suspected
// Nothing is stored: the outcome follows from the check runs, so a repeated
// delivery reaches the same answer. The time limit bounds every wait.
export async function checkedAlert(
  store: PostgresStore,
  finding: Finding,
  source: Run,
  queuedAt: number,
): Promise<"wait" | "confirmed" | "drop" | "suspected"> {
  const project = await store.get("project", finding.projectId);
  if (!checksFinding(project, finding)) return "suspected";
  const checks = await findingChecks(store, finding.id);
  const results = checks
    .filter((run) => run.state === "completed" && !run.uncertainWrite)
    .map((run) => run.fixResult?.status);
  if (results.includes("still_failing")) return "confirmed";
  const waiting =
    !runFinished(source) ||
    checks.some((run) => !runFinished(run)) ||
    (await automaticCheckCents(store, finding, project, source)) !== undefined;
  if (waiting && Date.now() - queuedAt < ALERT_WAIT_MS) return "wait";
  return results.includes("fixed") ? "drop" : "suspected";
}
