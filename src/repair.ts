import { reviewPublications } from "./review-publications.ts";
import { expiredReviewRuns } from "./expired-reviews.ts";
import { runFinished } from "./run-transitions.ts";
import { ensure } from "./domain.ts";
import type { Snapshot, Run } from "./domain.ts";
import type { Storage } from "./storage.ts";
import { PostgresStore } from "./postgres.ts";
import { allSettled } from "./settled.ts";
import { identityDirectory, isPersonOwner } from "./identity.ts";
import {
  currentWorkspaceRequest,
  type WorkspaceRequest,
} from "./workspace-request.ts";
import {
  creditLookup,
  PRIVATE_FIX_MESSAGE,
  repairRepository,
  validateRepairRepository,
} from "./repair-github.ts";
import { gh } from "./github-deployments.ts";
import type { GithubRequest } from "./github-deployments.ts";
import {
  forkBranch,
  repairSettingsSchema,
  repairWorkspaceConfig,
} from "./repair-plan.ts";
import type { RepairPlan, RepairRequestInput } from "./repair-plan.ts";
import { forkOption, forkSource, publicDestination } from "./repair-fork.ts";
export type RepairPreparation = { snapshot: Snapshot; repair: RepairPlan };
export type RepairRequest = RepairRequestInput & {
  findingId: string;
  publisher?: "lux-qa";
};
// A run's startedBy can be the owner of a schedule or shared credential.
// Only a direct request from a signed-in person establishes authorship.
export async function repairRequesterId(
  store: PostgresStore,
  context: WorkspaceRequest | undefined,
  installationId?: number,
) {
  if (
    !context ||
    context.owner !== store.owner ||
    context.accessKind ||
    context.chatConnectionId ||
    context.serviceAccountId ||
    !isPersonOwner(context.actor)
  )
    return;
  let id: string | undefined;
  if (context.actor === store.owner && installationId) {
    // In a personal workspace only this actor could complete GitHub OAuth.
    // The installation's account_login may be an organization.
    id = (
      await store.query(
        "SELECT github_user_id FROM lux_github_installations WHERE owner=$1 AND installation_id=$2",
        [context.actor, installationId],
      )
    ).rows[0]?.github_user_id;
  } else {
    id = await creditLookup(async () => {
      const directory = await identityDirectory();
      return directory.githubUserId?.(context.actor);
    });
  }
  if (id && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)))
    return Number(id);
}
export async function prepareRepair(
  store: PostgresStore,
  input: RepairRequest,
  injected?: GithubRequest,
): Promise<RepairPreparation> {
  const finding = await store.get("finding", input.findingId);
  const source = await store.get("run", finding.runId);
  // Lux writes fixes from the default branch, which does not have this bug.
  ensure(
    !finding.pullRequest,
    "This bug is in an open pull request. Fix it there.",
    409,
  );
  ensure(
    (finding.status === "confirmed" ||
      (finding.status === "suspected" &&
        source.execution === "openai_hosted")) &&
      !finding.duplicateOf,
    "Only an actionable, distinct bug can produce a fix.",
    409,
  );
  ensure(
    runFinished(source) && source.state !== "failed" && !source.uncertainWrite,
    "Finish the source run and reconcile its writes first.",
    409,
  );
  ensure(
    !(await store.forRun("resource", source.id)).some(
      (r) => r.state !== "complete",
    ),
    "Finish source cleanup before fixing code.",
    409,
  );
  const project = await store.get("project", finding.projectId);
  ensure(!project.privateRepository, PRIVATE_FIX_MESSAGE, 409);
  const settings = repairSettingsSchema.parse(
    project.repairSettings || { enabled: false },
  );
  const fork = input.publisher ? forkSource(project, source) : undefined;
  ensure(
    fork || settings.enabled,
    "Enable draft fixes for this project first.",
    409,
  );
  const previous = (
    await store.query(
      `SELECT data FROM lux_records WHERE owner=$1 AND kind='run'
     AND data ? 'repair' AND data#>>'{repair,findingId}'=$2 ORDER BY data->>'createdAt' DESC,sequence DESC LIMIT 1`,
      [store.owner, finding.id],
    )
  ).rows[0]?.data as Run | undefined;
  ensure(
    !previous || input.feedback || input.retry,
    "This finding already has a fix attempt. Open that attempt before starting another.",
    409,
  );
  ensure(
    !previous ||
      (!!previous.repair?.fork === !!fork && !(fork && previous.repairResult)),
    "Open the original fix before starting another.",
    409,
  );
  if (previous?.repair?.fork && input.retry) {
    const active = await store.query(
      "SELECT FROM lux_repair_approvals WHERE owner=$1 AND run_id=$2 AND lease IS NOT NULL AND lease_until>now()",
      [store.owner, previous.id],
    );
    ensure(!active.rowCount, "Publication is in progress.", 409);
  }
  if (previous && input.retry) {
    ensure(
      !previous.repairResult &&
        !previous.repairPublishing &&
        ["completed", "stopped", "failed", "blocked"].includes(
          previous.state,
        ) &&
        previous.repair!.revision < (settings.revisionLimit ?? 3),
      "This attempt cannot be retried automatically. Reconcile any publication first.",
      409,
    );
  }
  if (previous && !input.retry) {
    ensure(
      previous.repairResult &&
        previous.repair!.revision < (settings.revisionLimit ?? 3),
      "This fix has reached its version limit.",
      409,
    );
    ensure(
      input.sha === previous.repairResult.commit,
      "The reviewed commit changed. Reload the fix.",
      409,
    );
    ensure(
      ["completed", "stopped", "failed", "blocked"].includes(previous.state),
      "Wait for the current fix attempt to end.",
      409,
    );
  }
  // A new version of an open fix keeps the repository and base branch of its
  // PR. So does a retry of a version that ended before it changed that PR.
  const open = previous?.repairResult
    ? previous.repairResult
    : previous?.repair?.pullNumber
      ? { number: previous.repair.pullNumber, commit: previous.repair.startSha }
      : undefined;
  const repository =
    fork ?? (open ? previous!.repair!.repository : settings.repository!);
  const destination = fork ? await publicDestination(fork) : undefined;
  const { api, repo } =
    destination ??
    (injected
      ? {
          api: injected,
          repo: await validateRepairRepository(injected, repository),
        }
      : await repairRepository(store, settings, repository));
  const baseBranch =
    (open && previous!.repair!.baseBranch) || repo.default_branch;
  // A base branch that moved is reported before a pull request that changed.
  const [base, pr] = await allSettled([
    api(
      `/repos/${repository}/git/ref/heads/${fork ? encodeURIComponent(baseBranch) : baseBranch}`,
    ).then((value) => {
      const base = gh.ref.parse(value);
      ensure(
        !open || previous!.repair!.baseSha === base.object.sha,
        `${baseBranch} changed. Review the current base before another fix version.`,
        409,
      );
      return base;
    }),
    open
      ? api(`/repos/${repository}/pulls/${open.number}`).then((value) =>
          gh.pull.parse(value),
        )
      : Promise.resolve(undefined),
  ]);
  if (open)
    ensure(
      pr?.state === "open" &&
        pr.head.sha === open.commit &&
        pr.head.ref === previous!.repair!.branch &&
        pr.base.ref === baseBranch,
      "The reviewed PR changed. Reload it before another attempt.",
      409,
    );
  // Fix runs execute the repository's own install, build and test scripts.
  // They run only in a provider-hosted sandbox and carry no saved secrets:
  // no project or MCP credentials, API tokens, input files or test logins.
  const snapshot: Snapshot = {
    project: { ...project, mcps: [] },
    agent: {
      ...source.snapshot.agent,
      execution: "openai_hosted",
      apiCredentials: undefined,
      inputFiles: undefined,
      mode: "first",
      intervalMinutes: 0,
      cronExpression: undefined,
      regression: undefined,
      software: undefined,
      mcpTools: [],
      maxMinutes: settings.maxMinutes,
      maxCostCents: settings.maxCostCents,
      task: `Fix only this bug: ${finding.title}`,
    },
  };
  const revision = (previous?.repair?.revision || 0) + 1;
  return {
    snapshot,
    repair: {
      findingId: finding.id,
      ...(destination && {
        fork: { repositoryId: destination.repo.id, sourceRunId: source.id },
      }),
      repository,
      baseBranch,
      workspace: repairWorkspaceConfig(settings),
      baseSha: base.object.sha,
      startSha: open?.commit || base.object.sha,
      branch: fork
        ? forkBranch(finding.id, revision)
        : previous?.repair?.branch || `lux/fix-${finding.id}`,
      title: finding.title.slice(0, 200),
      expected: finding.expected,
      actual: finding.actual,
      steps: finding.steps,
      feedback:
        input.feedback ||
        (input.retry && open ? previous?.repair?.feedback : undefined),
      pullNumber: open?.number,
      revision,
    },
  };
}
export const repairRevision = (project: Snapshot["project"]) =>
  `"${project.updatedAt ?? project.createdAt}"`;
export async function repairStatus(store: Storage, projectId: string) {
  const [project, runs] = await Promise.all([
    store.get("project", projectId),
    store.listRuns({ projectId, repairOnly: true }),
  ]);
  const links = new Set<string>();
  const repositories = new Map<string, number[]>();
  for (const run of runs) {
    if (!run.repair || !run.repairResult) continue;
    const name = run.repair.repository;
    const numbers = repositories.get(name) || [];
    numbers.push(run.repairResult.number);
    repositories.set(name, numbers);
  }
  if (store instanceof PostgresStore)
    await Promise.all(
      [...repositories].map(async ([name, numbers]) => {
        const published = await reviewPublications(store, name, numbers);
        for (const { run_id } of published.values()) links.add(run_id);
      }),
    );
  const expired =
    store instanceof PostgresStore
      ? await expiredReviewRuns(
          store,
          runs
            .filter((run) => run.repairResult && !links.has(run.id))
            .map((run) => run.id),
        )
      : new Set<string>();
  const forkRepository =
    store instanceof PostgresStore
      ? await forkOption(store, project)
      : undefined;
  const waiting = new Set<string>();
  if (
    forkRepository &&
    store instanceof PostgresStore &&
    runs.some((r) => r.repair?.fork && !r.repairResult)
  ) {
    const { rows } = await store.query(
      "SELECT run_id FROM lux_repair_approvals WHERE owner=$1 AND used_at IS NULL AND expires_at>now() AND (approver IS NULL OR approver=$2)",
      [store.owner, currentWorkspaceRequest()?.actor],
    );
    for (const row of rows) waiting.add(row.run_id);
  }
  return {
    revision: repairRevision(project),
    forkRepository,
    settings: repairSettingsSchema.parse(
      project.repairSettings || { enabled: false },
    ),
    attempts: runs
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => ({
        id: r.id,
        state: r.state,
        createdAt: r.createdAt,
        maxMinutes: r.snapshot.agent.maxMinutes,
        error: r.error,
        publicationPending:
          r.repairPublishing && !r.repairResult && !r.repair?.fork,
        ...(waiting.has(r.id) &&
          !r.repairPublishing && { awaitingApproval: true }),
        ...(r.repair?.fork && r.repairPublishing && { forkClaimed: true }),
        repair: r.repair,
        result: r.repairResult,
        ...(links.has(r.id) && { published: true }),
        // Lux saves this at the merge and keeps it after the review expires.
        ...((links.has(r.id) || expired.has(r.id)) && {
          mergeVerification: r.mergeVerification,
        }),
        ...(expired.has(r.id) &&
          !r.mergeVerification && { reviewExpired: true }),
      })),
    reviewUrl: "#reviews",
  };
}
