import { projectRepository } from "./repository-address.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import {
  reviewPublications,
  matchesPublication,
  type PublishedPull,
} from "./review-publications.ts";
import { randomUUID } from "node:crypto";
import {
  findingFixRequestStatus,
  fixRequestStatus,
  type FixRequestStatus,
} from "./fix-request-status.ts";
import {
  DEPLOY_FIX_CHECK_LIMIT,
  deployCandidates,
  latestStatus,
} from "./deployment-fixes.ts";
import { activeLuxTest } from "./self-test.ts";
import { ModelAccessThrottle } from "./account-provider-keys.ts";
import { OpenAIKeyError } from "./account-openai.ts";
import { AdmissionCapacityError } from "./admission-errors.ts";
import { ACTIVE, ScopeConflictError, UserError, ensure } from "./domain.ts";
import type { Finding, FixRequest, Run } from "./domain.ts";
import { enqueue } from "./hosted-runs.ts";
import { log, withLogContext } from "./operational-logs.ts";
import { database, PostgresStore } from "./postgres.ts";
import { getFindingWorkflow, updateFindingQueue } from "./finding-queue.ts";
import { eachOwnerTogether } from "./settled.ts";

// A person marks a finding fixed. Lux then confirms it with a fix check, either
// after the next production deploy or when someone asks for a check now.
//
// The finding stores only the request. Its status comes from the newest fix
// check run that started after the request:
//
//   no request ──mark fixed──▶ waiting_for_deploy
//   waiting_for_deploy ──deploy or check now──▶ checking   (a check run exists)
//   checking ──run completes "fixed"──▶ passed        (settled; moves to done)
//   checking ──run completes "still failing"──▶ still_broken (settled)
//   checking ──run stops, fails, or is uncertain──▶ check_failed (settled)
//   waiting_for_deploy or checking ──undo──▶ no request
//   any settled status ──mark fixed──▶ a new request
//
// Each request gets at most one automatic check, which bounds deploy spending.

export { DEPLOY_FIX_CHECK_LIMIT };

async function checkRuns(store: PostgresStore, findingId: string) {
  const result = await store.query(
    `SELECT data FROM lux_records WHERE owner=$1 AND kind='run'
     AND COALESCE(data->'nativeCheck'->>'findingId',data->'fixCheck'->>'findingId')=$2
     ORDER BY sequence DESC LIMIT 20`,
    [store.owner, findingId],
  );
  return result.rows.map((row) => row.data as Run);
}

// The status the finding page shows. Undefined without a request.
export async function findingFixStatus(store: PostgresStore, finding: Finding) {
  if (!finding.fixRequest) return undefined;
  return findingFixRequestStatus(
    finding.fixRequest,
    finding.fixRequest.settledAt ? [] : await checkRuns(store, finding.id),
    finding.id,
  );
}

// Whether a successful production deploy of the project starts fix checks.
export async function projectWatchesDeploys(
  store: PostgresStore,
  projectId: string,
  repository?: string,
  repositoryId?: number,
) {
  const result = await store.query(
    `SELECT 1 FROM lux_deployment_rules r JOIN lux_records a
       ON a.owner=r.owner AND a.kind='agent' AND a.id::text=r.agent_id::text
     WHERE r.owner=$1 AND r.enabled AND r.environment='production' AND a.data->>'projectId'=$2
       AND CASE WHEN $4::bigint IS NOT NULL THEN r.repository_id=$4
         ELSE $3::text IS NULL OR lower(r.repository_name)=lower($3) END LIMIT 1`,
    [store.owner, projectId, repository, repositoryId],
  );
  return !!result.rowCount;
}

// A blocked attempt is recorded only after the deployment includes the merge.
// Show the reason only while the same request, deployment and blocker are live.
export async function findingFixWait(store: PostgresStore, finding: Finding) {
  const request = finding.fixRequest;
  if (
    !request?.requestedAt ||
    request.autoCheckedAt ||
    request.checkUnavailable ||
    request.settledAt ||
    request.deploymentId ||
    finding.duplicateOf ||
    finding.pullRequest ||
    !["confirmed", "suspected"].includes(finding.status)
  )
    return;
  const merged = !!request.mergedRevision;
  if (
    merged &&
    (!request.mergedRepository ||
      !/^[a-f0-9]{40}$/.test(request.mergeCommit ?? ""))
  )
    return;
  const since = Date.parse((merged && request.mergedAt) || request.requestedAt);
  if (!Number.isFinite(since)) return;
  const { rows } = await store.query(
    `SELECT r.highest_status_id IS NULL AS fresh,
       e.production_created_at AS created, e.created_at AS received,
       e.fix_checks<$7 AND e.production_sha ~ '^[a-f0-9]{40}$'
         AND t.retry_at IS NOT NULL AND b.data->>'state'=ANY($8::text[])
         AND NOT (b.data->>'state'='blocked' AND b.data->>'completedAt' IS NOT NULL) AS blocked
     FROM lux_deployment_rules r
     JOIN lux_records a ON a.owner=r.owner AND a.kind='agent' AND a.id=r.agent_id
     LEFT JOIN lux_deployment_events e ON e.rule_id=r.id AND e.status_id=${latestStatus}
       AND (e.production_success_at IS NULL OR e.status_id=r.latest_timed_id)
       AND e.production_project_id::text=$2 AND e.production_repository_id=r.repository_id
       AND e.production_installation_id=r.installation_id
     LEFT JOIN lux_deployment_fix_attempts t ON t.rule_id=r.id AND t.deployment_id=e.deployment_id
       AND t.finding_id=$5 AND t.requested_at=$6
     LEFT JOIN lux_records b ON b.owner=r.owner AND b.kind='run' AND b.id=t.blocked_by
     WHERE r.owner=$1 AND r.enabled AND r.environment='production' AND a.data->>'projectId'=$2
       AND CASE WHEN $4::bigint IS NOT NULL THEN r.repository_id=$4
         ELSE $3::text IS NULL OR lower(r.repository_name)=lower($3) END`,
    [
      store.owner,
      finding.projectId,
      request.mergedRepository,
      request.mergedRepositoryId,
      finding.id,
      request.requestedAt,
      DEPLOY_FIX_CHECK_LIMIT,
      ACTIVE,
    ],
  );
  if (!rows.length) return;
  const earliest = merged ? Math.floor(since / 1000) * 1000 : since;
  if (
    merged &&
    rows.some((row) => row.blocked && row.created?.getTime() >= earliest)
  )
    return "busy";
  if (
    rows.every(
      (row) =>
        row.fresh ||
        (merged ? row.created : row.received)?.getTime() < earliest,
    )
  )
    return "deployment";
}

async function openState(store: PostgresStore, finding: Finding) {
  const { states } = await getFindingWorkflow(store);
  const key = finding.queueState || "triage";
  const state = states.find((item) => item.key === key) || states[0]!;
  return { states, state };
}

type StartFixCheck = (
  store: PostgresStore,
  finding: Finding,
) => Promise<unknown>;

export async function startFixCheck(store: PostgresStore, finding: Finding) {
  const source = await store.get("run", finding.runId);
  return enqueue(store, source.agentId, false, finding.id, "api");
}

// Only a confirmed merge of the recorded revision can schedule a check.
// The workspace lock serializes the decision with webhook retries. Keep the
// receipt on the publication run, even if someone later cancels the check.
export async function verifyMergedPull(
  store: PostgresStore,
  repository: string,
  pull: PublishedPull,
  start: StartFixCheck = startFixCheck,
) {
  return store.transaction(async () => {
    const publication = (
      await reviewPublications(store, repository, [pull.number])
    ).get(pull.number);
    if (
      !publication ||
      !matchesPublication(publication, pull) ||
      publication.commit_sha !== pull.head.sha ||
      publication.attempted
    )
      return;
    const context = currentWorkspaceRequest();
    const id = publication.finding_id;
    const finding = await store.get("finding", id);
    const eligible =
      !finding.duplicateOf &&
      !finding.pullRequest &&
      ["confirmed", "suspected"].includes(finding.status) &&
      (await openState(store, finding)).state.category === "open" &&
      (await findingFixStatus(store, finding))?.state !== "checking";
    let verification: NonNullable<Run["mergeVerification"]> = "unavailable";
    if (eligible) {
      const now = new Date().toISOString();
      const mayRun = !context || context.scopes.includes("run");
      const wait =
        mayRun &&
        !finding.sourceCode?.length &&
        (await projectWatchesDeploys(
          store,
          finding.projectId,
          repository,
          pull.repositoryId,
        )) &&
        !projectRepository(await store.get("project", finding.projectId));
      const fixRequest: FixRequest = {
        requestedAt: now,
        requestedBy: context?.actor || "lux",
        ...(wait
          ? {
              mergedRepository: repository.toLowerCase(),
              mergedRepositoryId: pull.repositoryId,
              mergedAt: pull.merged_at ?? now,
              mergeCommit: pull.merge_commit_sha ?? undefined,
            }
          : { autoCheckedAt: now }),
        mergedRevision: pull.head.sha,
      };
      const current = await store.update("finding", id, { fixRequest });
      await recordActivity(store, id, fixRequest.requestedBy, "fix_requested");
      if (wait) verification = "waiting_for_deploy";
      else {
        try {
          ensure(mayRun, "Run access is required for verification.", 403);
          await store.savepoint(() => start(store, current));
          verification = "started";
        } catch (error) {
          log.error("Verification after merge did not start.", id, error);
          await store.update("finding", id, {
            fixRequest: { ...fixRequest, checkUnavailable: true },
          });
        }
      }
    }
    await store.update("run", publication.run_id, {
      mergeVerification: verification,
    });
    return verification;
  });
}

// Marks a finding fixed. Repeating the request while it is unsettled changes
// nothing. With checkNow, it also starts a check unless one is running.
export async function markFindingFixed(
  store: PostgresStore,
  id: string,
  actor: string,
  checkNow = false,
  start: StartFixCheck = startFixCheck,
) {
  return store.transaction(async () => {
    const finding = await store.get("finding", id);
    ensure(
      !finding.duplicateOf,
      "Mark the original finding fixed instead of this duplicate.",
      409,
    );
    ensure(
      ["confirmed", "suspected"].includes(finding.status),
      "Only confirmed or suspected findings can be marked fixed.",
      409,
    );
    // A production deploy says nothing about an unmerged pull request. The next
    // preview check tests this finding again.
    ensure(
      !finding.pullRequest || checkNow,
      "Push the fix to the pull request. Lux checks this finding again on the next preview.",
      409,
    );
    const { state } = await openState(store, finding);
    ensure(
      state.category === "open",
      "Reopen this finding before you mark it fixed.",
      409,
    );
    let current = finding;
    if (!finding.fixRequest?.requestedAt || finding.fixRequest.settledAt) {
      const fixRequest: FixRequest = {
        requestedAt: new Date().toISOString(),
        requestedBy: actor,
      };
      current = await store.update("finding", id, { fixRequest });
      await recordActivity(store, id, actor, "fix_requested");
    }
    if (checkNow) {
      const status = fixRequestStatus(
        current.fixRequest!,
        await checkRuns(store, id),
        id,
      );
      ensure(
        status.state !== "checking",
        "A fix check is already running.",
        409,
      );
      await start(store, current);
    }
    return {
      finding: current,
      fixStatus: await findingFixStatus(store, current),
    };
  });
}

export async function cancelFixRequest(
  store: PostgresStore,
  id: string,
  actor: string,
) {
  return store.transaction(async () => {
    const finding = await store.get("finding", id);
    if (!finding.fixRequest?.requestedAt || finding.fixRequest.settledAt)
      return { finding, fixStatus: await findingFixStatus(store, finding) };
    const updated = await store.update("finding", id, {
      fixRequest: undefined,
    });
    await recordActivity(store, id, actor, "fix_request_canceled");
    return { finding: updated, fixStatus: undefined };
  });
}

// Starts one fix check for each waiting request on a project after a
// successful production deploy. A request is checked automatically only once.
export async function checkFixesAfterDeploy(
  store: PostgresStore,
  projectId: string,
  deploymentId: string,
  start: StartFixCheck = startFixCheck,
  deployment?: {
    repository: string;
    repositoryId?: number;
    mergedOnly?: boolean;
    deadline?: number;
    ruleId?: string;
    claim?: (merged: boolean) => Promise<boolean>;
    includes: (commit: string, requestedAt: string) => Promise<boolean>;
  },
) {
  // Dispatch can resume comparisons. Manual requests only have this webhook,
  // so keep paging past refused starts without counting them as paid slots.
  async function* waiting() {
    const cutoff = new Date().toISOString();
    let after: string | undefined;
    let sequence: string | undefined;
    let comparisons = DEPLOY_FIX_CHECK_LIMIT;
    for (;;) {
      const { rows } = await store.query(
        `SELECT f.data,f.sequence,t.retry_at
         ${deployCandidates(false)}
         AND (t.retry_at IS NULL OR t.retry_at<=now())
         AND ($3::int>0 OR NOT (f.data->'fixRequest' ? 'mergedRevision'))
         AND ($9::text IS NULL OR (
           (f.data#>>'{fixRequest,requestedAt}',f.sequence)>($9,$10::bigint)
           AND f.data#>>'{fixRequest,requestedAt}'<=$11))
         ORDER BY t.retry_at NULLS FIRST,f.data#>>'{fixRequest,requestedAt}',f.sequence
         LIMIT ${DEPLOY_FIX_CHECK_LIMIT}`,
        [
          store.owner,
          projectId,
          comparisons,
          deployment?.repository.toLowerCase(),
          deployment?.repositoryId,
          deployment?.ruleId,
          deployment?.ruleId ? deploymentId : null,
          !!deployment?.mergedOnly,
          after,
          sequence,
          cutoff,
        ],
      );
      for (const row of rows) {
        const finding = row.data as Finding;
        after = finding.fixRequest!.requestedAt;
        sequence = row.sequence;
        if (finding.fixRequest!.mergedRevision) {
          if (!comparisons) continue;
          comparisons--;
        }
        yield finding;
      }
      // Retries sort after every manual request and have their own dispatcher.
      if (
        deployment?.mergedOnly ||
        rows.length < DEPLOY_FIX_CHECK_LIMIT ||
        rows.at(-1)?.retry_at
      )
        break;
    }
  }
  const defer = async (
    finding: Finding,
    seconds: number | null,
    blocker?: string,
  ) => {
    if (!deployment?.ruleId || !finding.fixRequest?.mergedRevision) return;
    await store.query(
      `INSERT INTO lux_deployment_fix_attempts(rule_id,deployment_id,finding_id,requested_at,retry_at,blocked_by)
       SELECT rule_id,deployment_id,$3,$4,now()+$5*interval '1 second',$6
       FROM lux_deployment_events WHERE rule_id=$1 AND deployment_id=$2
       ON CONFLICT(rule_id,deployment_id,finding_id) DO UPDATE SET requested_at=excluded.requested_at,
         retry_at=excluded.retry_at,blocked_by=excluded.blocked_by`,
      [
        deployment.ruleId,
        deploymentId,
        finding.id,
        finding.fixRequest.requestedAt,
        seconds,
        blocker,
      ],
    );
  };
  const started: string[] = [];
  for await (const candidate of waiting()) {
    if (started.length >= DEPLOY_FIX_CHECK_LIMIT) break;
    if (deployment?.deadline && Date.now() >= deployment.deadline) break;
    const request = candidate.fixRequest!;
    let admitting = false;
    try {
      // A squash merge has a different commit from the published head.
      // Check GitHub outside the workspace lock, then re-read under it.
      if (
        request.mergedRevision &&
        (!request.mergeCommit ||
          !(await deployment?.includes(
            request.mergeCommit,
            request.mergedAt ?? request.requestedAt,
          )))
      ) {
        await defer(candidate, null);
        continue;
      }
      await store.transaction(async () => {
        const finding = await store.get("finding", candidate.id);
        const current = finding.fixRequest;
        if (
          !current ||
          current.requestedAt !== request.requestedAt ||
          current.mergeCommit !== request.mergeCommit ||
          current.mergedRevision !== request.mergedRevision ||
          current.mergedRepositoryId !== request.mergedRepositoryId ||
          current.mergedRepository !== request.mergedRepository ||
          current.mergedAt !== request.mergedAt ||
          !["confirmed", "suspected"].includes(finding.status) ||
          current.autoCheckedAt ||
          current.checkUnavailable ||
          current.settledAt ||
          finding.pullRequest ||
          finding.projectId !== projectId ||
          finding.duplicateOf ||
          (await findingFixStatus(store, finding))?.state !==
            "waiting_for_deploy" ||
          (await openState(store, finding)).state.category !== "open"
        )
          return;
        if (deployment?.ruleId && current.mergedRevision) {
          const source = await store.get("run", finding.runId);
          const active = (await store.active()).find(
            (run) => run.agentId === source.agentId || activeLuxTest([run]),
          );
          if (active) return defer(finding, 0, active.id);
        }
        if (
          deployment?.claim &&
          !(await deployment.claim(!!current.mergedRevision))
        )
          return;
        admitting = true;
        await start(store, finding);
        await store.update("finding", finding.id, {
          fixRequest: {
            ...current,
            autoCheckedAt: new Date().toISOString(),
            deploymentId,
          },
        });
        started.push(finding.id);
      });
    } catch (error) {
      // A refusal only applies to this deployment. Check now stays available.
      if (deployment?.ruleId && request.mergedRevision) {
        if (error instanceof ScopeConflictError)
          await defer(candidate, 0, error.runId);
        else if (error instanceof AdmissionCapacityError)
          await defer(candidate, 0);
        else if (
          error instanceof ModelAccessThrottle ||
          (error instanceof OpenAIKeyError &&
            error.code.endsWith("_rate_limited"))
        )
          await defer(candidate, 60);
        else if (
          admitting &&
          error instanceof UserError &&
          error.status < 500
        ) {
          await defer(candidate, null);
        } else await defer(candidate, 60);
      }
      log.error("A fix check after deploy did not start.", candidate.id, error);
    }
  }
  return started;
}

// Settles a request whose check finished. A confirmed fix moves the finding
// to the workflow's first done state; other results leave its state alone.
export async function settleFixRequest(store: PostgresStore, id: string) {
  return store.transaction(async () => {
    const finding = await store.get("finding", id);
    const request = finding.fixRequest;
    if (!request || request.settledAt) return undefined;
    const status = fixRequestStatus(request, await checkRuns(store, id), id);
    if (status.state === "waiting_for_deploy" || status.state === "checking")
      return undefined;
    const { states, state } = await openState(store, finding);
    const done = states.find((item) => item.category === "done");
    if (status.state === "passed" && state.category === "open" && done)
      await updateFindingQueue(store, id, "lux", { state: done.key });
    await store.update("finding", id, {
      fixRequest: {
        ...request,
        settledAt: status.checkedAt,
        outcome: status.state,
        runId: status.runId,
      },
    });
    return status;
  });
}

// Requests whose check may have finished, oldest first. Uses the
// lux_findings_fix_request partial index.
// `settled` runs after each settlement commits, for work outside Lux such as
// reporting to a linked tracker. Its failure does not undo the settlement.
export async function settleFixRequests(
  limit = 20,
  settled?: (
    store: PostgresStore,
    findingId: string,
    status: FixRequestStatus,
  ) => Promise<void>,
) {
  const rows = (
    await database().query(
      `SELECT f.owner,f.id FROM lux_records f
       WHERE f.kind='finding' AND f.data ? 'fixRequest'
         AND NOT (f.data->'fixRequest' ? 'settledAt')
         AND EXISTS (SELECT 1 FROM lux_records r WHERE r.owner=f.owner AND r.kind='run'
           AND COALESCE(r.data->'nativeCheck'->>'findingId',r.data->'fixCheck'->>'findingId')=f.id::text
           AND r.data->>'state' IN ('completed','stopped','failed')
           AND r.data->>'createdAt' >= f.data#>>'{fixRequest,requestedAt}')
       ORDER BY f.data#>>'{fixRequest,requestedAt}' LIMIT $1`,
      [limit],
    )
  ).rows as { owner: string; id: string }[];
  // Reporting waits for the linked tracker, so a slow one holds up no other.
  const settle = (row: (typeof rows)[number]) =>
    withLogContext({ owner: row.owner }, async () => {
      const store = new PostgresStore(row.owner);
      const status = await settleFixRequest(store, row.id).catch((error) => {
        log.error(
          "A fix request needs another settlement attempt.",
          row.id,
          error,
        );
        return undefined;
      });
      if (status && settled)
        await settled(store, row.id, status).catch((error) =>
          log.error("A settled fix check was not reported.", row.id, error),
        );
    });
  await eachOwnerTogether(rows, Infinity, settle);
  return rows.length;
}

async function recordActivity(
  store: PostgresStore,
  findingId: string,
  actor: string,
  kind: "fix_requested" | "fix_request_canceled",
) {
  await store.query(
    `INSERT INTO lux_finding_activity(owner,id,finding_id,actor_user_id,kind,from_value,to_value,reason)
     VALUES($1,$2,$3,$4,$5,'null'::jsonb,'null'::jsonb,NULL)`,
    [store.owner, randomUUID(), findingId, actor, kind],
  );
}
